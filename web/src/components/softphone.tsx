import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api, askAboutSession, goToSignIn, holdPage, leaveIfOver, onSessionOver, phoneBusy, qs, sessionOver, staysForRingBack, stillSignedIn, untilSignedOut,
} from '../lib/api';
import { useAuth } from '../lib/auth';
import { cleanDial, isEmergency } from '../lib/dial';
import { timeOfDay } from '../lib/format';
import { post, put, useAction } from '../lib/hooks';
import { Badge, Button, ErrorNote, Modal, Toggle, cx } from './ui';

/**
 * The browser phone: the portal itself registering to the switch as one of
 * the person's devices, over the secure WebSocket the mobile app uses, and
 * making and taking calls with the browser's own WebRTC.
 *
 * Held in a provider above every page, so moving around the portal does not
 * drop a call or stop the phone ringing. Only one tab runs it at a time: the
 * switch keeps one registration per browser phone, and two tabs would take it
 * from each other every few seconds. The others say where it is open.
 *
 * Everything about whether somebody may have one is the server's
 * (routes/softphone.js); this only asks.
 */

export type SoftphoneConfig = {
  device_id: number;
  label: string;
  sip: {
    username: string;
    password: string;
    domain: string;
    ws_uri: string;
    ice_servers: RTCIceServer[];
    extension: string;
    display_name: string;
  };
  emergency: { device_id: number; address: string; dispatchable: boolean; status: string | null; needs: string | null };
  notice: { accepted: boolean; version: string; text: string[] };
  warnings: string[];
};

export type SoftphoneStatus = {
  account_enabled: boolean;
  person_enabled: boolean;
  allowed: boolean;
  reason: string;
  device: {
    id: number;
    label: string;
    status: string;
    disabled_by: string;
    notice_accepted: boolean;
    emergency: SoftphoneConfig['emergency'];
  } | null;
  config: SoftphoneConfig | null;
};

/** What the person sees the phone doing. */
export type LineState = 'off' | 'connecting' | 'ready' | 'failed' | 'elsewhere';

export type CallState = {
  id: string;
  direction: 'in' | 'out';
  /** ringing: an incoming call not yet answered; dialling: an outgoing one not yet answered. */
  phase: 'ringing' | 'dialling' | 'early' | 'up' | 'ended';
  remote: string;
  remoteName: string;
  held: boolean;
  muted: boolean;
  startedAt: number | null;
  endedReason: string;
  /** To 911 or 933, or one that came in when 911 may be ringing back. */
  emergency: boolean;
};

/** The call in progress, and a second one that is ringing or on hold beside it. */
type Calls = { call: CallState | null; waiting: CallState | null };

type Ctx = {
  status: SoftphoneStatus | undefined;
  line: LineState;
  lineError: string;
  call: CallState | null;
  waiting: CallState | null;
  /** Such a call is up here. Nothing on the page ends it but the people on it. */
  onEmergency: boolean;
  connect: () => Promise<void>;
  /** Nothing while such a call is up. */
  disconnect: () => void;
  dial: (number: string) => void;
  answer: () => void;
  hangup: () => void;
  decline: () => void;
  answerWaiting: () => void;
  declineWaiting: () => void;
  toggleHold: () => void;
  toggleMute: () => void;
  dtmf: (tone: string) => void;
  transfer: (number: string) => void;
  /** Until when 911 may ring this phone back; 0 when nobody called it. */
  ringBackUntil: number;
};

const SoftphoneContext = createContext<Ctx | null>(null);
export const useSoftphone = () => useContext(SoftphoneContext);

/** The person's own browser phone, as the server sees it. Shared by the nav, the page and the provider. */
export function useSoftphoneStatus(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    // Keyed by who is signed in, so a credential cached for one person can
    // never be read back for the next one in the same tab.
    queryKey: ['softphone', user ? `${user.is_staff ? 's' : 'u'}${user.id}` : ''],
    queryFn: () => api<SoftphoneStatus>('/softphone', { background: true }),
    enabled,
    // The credential is in it; it is never written anywhere but memory.
    staleTime: 60_000,
    // The media relay's password in it lasts a day, and this page can stay
    // open for a week without anybody coming back to it.
    refetchInterval: untilSignedOut(60 * 60_000),
    refetchIntervalInBackground: true,
  });
}

/** How long after a 911 call the phone stays connected when the session is over, for the dispatcher to ring back. */
const RING_BACK_MS = 30 * 60_000;
/** How often a connected phone asks whether its person is still signed in. */
const CHECK_MS = 2 * 60_000;

/** What a phone whose person is signed out says to anything but 911 and 933. */
const ONLY_911 = 'Your session has ended. Until you sign in again this phone can only call 911 and 933.';

/** The call has been over long enough to have read that it is. */
const READ_MS = 1200;

/**
 * A short ring, made in the browser, so no sound file has to be fetched or
 * allowed. One sound for every call that is ringing, and it goes on until none
 * is: a second caller who gives up must not silence the first, who may be 911.
 */
function makeRinger() {
  const ringing = new Set<object>();
  let ctx: AudioContext | null = null;
  let timer: number | null = null;
  const beep = () => {
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const [freq, at] of [[440, 0], [480, 0]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.08, now + at + 0.05);
      gain.gain.setValueAtTime(0.08, now + 1.6);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.9);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + at);
      osc.stop(now + 2);
    }
  };
  const quietIfNone = () => {
    if (ringing.size) return;
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  };
  return {
    start(session: object) {
      ringing.add(session);
      if (timer !== null) return;
      try {
        ctx = ctx ?? new AudioContext();
        void ctx.resume();
        beep();
        timer = window.setInterval(beep, 4000);
      } catch {
        // No audio output: the panel still shows the call.
      }
    },
    /** This call is answered, declined or over. Another may still be ringing. */
    stop(session: object | null) {
      if (session) ringing.delete(session);
      quietIfNone();
    },
    stopAll() {
      ringing.clear();
      quietIfNone();
    },
  };
}

function remoteOf(session: any): { remote: string; remoteName: string } {
  const id = session?.remote_identity;
  return { remote: String(id?.uri?.user ?? ''), remoteName: String(id?.display_name ?? '') };
}

/**
 * Runs the phone. Renders its children unchanged; the call panel is
 * <SoftphoneDock />, placed by the layout. Above every page a signed-in person
 * can come to (App.tsx), the ones without the layout too: taken down for a
 * moment, it hangs up.
 */
export function SoftphoneProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  // Only somebody on an account can hold one; staff are never asked.
  const eligible = Boolean(user && !user.is_staff && user.tenant_id);
  const { data: status } = useSoftphoneStatus(eligible);

  const [line, setLine] = useState<LineState>('off');
  const [lineError, setLineError] = useState('');
  const [calls, setCalls] = useState<Calls>({ call: null, waiting: null });
  const { call, waiting } = calls;

  const uaRef = useRef<any>(null);
  const sessionRef = useRef<any>(null);
  const waitingRef = useRef<any>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ringer = useMemo(makeRinger, []);
  const releaseLock = useRef<(() => void) | null>(null);
  const [ringBackUntil, setRingBackUntil] = useState(0);
  const ringBackRef = useRef(0);
  const ringBack = useCallback((until: number) => {
    ringBackRef.current = until;
    setRingBackUntil(until);
  }, []);
  /** The calls that nothing on the page may end. */
  const emergencies = useRef(new WeakSet<object>());
  const configRef = useRef<SoftphoneConfig | null>(null);
  configRef.current = status?.config ?? null;

  /** What the person hears: the call in progress, and never the one on hold. */
  const playRemote = useCallback((session: any) => {
    const pc: RTCPeerConnection | undefined = session?.connection;
    if (!pc || sessionRef.current !== session || !audioRef.current) return;
    const stream = new MediaStream();
    pc.getReceivers().forEach((r) => r.track && stream.addTrack(r.track));
    audioRef.current.srcObject = stream;
    void audioRef.current.play().catch(() => undefined);
  }, []);

  /**
   * The call in progress is over and another is ringing or on hold beside it:
   * that one is the call now. Without this a caller on hold, or 911, would have
   * nothing on the page to be picked up again or ended with.
   */
  const promote = useCallback(() => {
    const next = waitingRef.current;
    if (!next || sessionRef.current) return;
    sessionRef.current = next;
    waitingRef.current = null;
    setCalls((c) => ({ call: c.waiting, waiting: null }));
    if (next.isEstablished()) playRemote(next);
  }, [playRemote]);

  const watch = useCallback(
    (session: any, direction: 'in' | 'out', target: string, asWaiting = false) => {
      const id = String(session.id ?? Math.random());
      const ident = direction === 'in' ? remoteOf(session) : { remote: target, remoteName: '' };
      const initial: CallState = {
        id,
        direction,
        phase: direction === 'in' ? 'ringing' : 'dialling',
        ...ident,
        held: false,
        muted: false,
        startedAt: null,
        endedReason: '',
        // The dispatcher rings back from any number, so whoever rings now may be one.
        emergency: direction === 'out' ? isEmergency(target) : phoneBusy('911') || ringBackRef.current > Date.now(),
      };
      const update = (patch: Partial<CallState>) => {
        const apply = (c: CallState | null) => (c && c.id === id ? { ...c, ...patch } : c);
        setCalls((c) => ({ call: apply(c.call), waiting: apply(c.waiting) }));
      };
      if (asWaiting) {
        waitingRef.current = session;
        setCalls((c) => ({ ...c, waiting: initial }));
      } else {
        sessionRef.current = session;
        setCalls((c) => ({ ...c, call: initial }));
      }
      if (initial.emergency) emergencies.current.add(session);
      const listen = (pc: RTCPeerConnection) => {
        pc.addEventListener('track', () => playRemote(session));
        playRemote(session);
      };
      if (session.connection) listen(session.connection);
      session.on('peerconnection', (e: any) => listen(e.peerconnection));
      // The browser gathers its network addresses before the call is offered,
      // and by default waits for every STUN and TURN server it was given to
      // answer. One that never answers -- a relay that is down, a firewall
      // that drops the query -- holds the call at "Calling…" for the better
      // part of a minute. So the offer goes as soon as a relay address has
      // been found, or two seconds after the first address, whichever is
      // first: the switch completes the rest with ICE as the call sets up.
      let gathering: number | null = null;
      session.on('icecandidate', (e: any) => {
        if (e.candidate?.type === 'relay') {
          if (gathering !== null) window.clearTimeout(gathering);
          e.ready();
          return;
        }
        if (gathering === null) gathering = window.setTimeout(() => e.ready(), 2000);
      });
      session.on('progress', () => update({ phase: direction === 'in' ? 'ringing' : 'early' }));
      session.on('accepted', () => update({ phase: 'up', startedAt: Date.now() }));
      session.on('confirmed', () => {
        update({ phase: 'up' });
        playRemote(session);
      });
      session.on('hold', () => update({ held: true }));
      session.on('unhold', () => update({ held: false }));
      session.on('muted', () => update({ muted: true }));
      session.on('unmuted', () => update({ muted: false }));
      const finish = (e: any) => {
        ringer.stop(session);
        if (/911$/.test(target) && direction === 'out' && initial.emergency) {
          ringBack(Date.now() + RING_BACK_MS);
          window.setTimeout(leaveIfOver, RING_BACK_MS + 1000);
        }
        // Nothing happens while the session is good.
        window.setTimeout(leaveIfOver, READ_MS);
        const reason = e?.cause && e.cause !== 'Terminated' && e.cause !== 'Bye' ? String(e.cause) : '';
        if (waitingRef.current === session) {
          waitingRef.current = null;
          setCalls((c) => ({ ...c, waiting: null }));
          return;
        }
        if (sessionRef.current === session) sessionRef.current = null;
        if (waitingRef.current) {
          promote();
          return;
        }
        update({ phase: 'ended', endedReason: reason });
        // Left on the panel briefly, so "Busy" or "Rejected" is read rather than flashed.
        window.setTimeout(() => setCalls((c) => (c.call?.id === id ? { ...c, call: null } : c)), reason ? 4000 : READ_MS);
      };
      session.on('ended', finish);
      session.on('failed', finish);
    },
    [playRemote, promote, ringer, ringBack],
  );

  // What holds this page when the session is over (lib/api.ts).
  useEffect(() => {
    holdPage(() => {
      const up = [sessionRef.current, waitingRef.current].filter(Boolean);
      return [
        ...(up.some((s) => emergencies.current.has(s)) ? ['911' as const] : []),
        ...(up.length ? ['call' as const] : []),
        ...(uaRef.current && ringBackRef.current > Date.now() ? ['callback' as const] : []),
      ];
    });
    return () => holdPage(false);
  }, []);

  const stop = useCallback(() => {
    ringer.stopAll();
    try {
      uaRef.current?.stop();
    } catch {
      // Already stopped.
    }
    uaRef.current = null;
    releaseLock.current?.();
    releaseLock.current = null;
  }, [ringer]);

  const start = useCallback(
    // The library is loaded the first time somebody connects, so nobody who
    // never uses the browser phone downloads it.
    (cfg: SoftphoneConfig, JsSIP: typeof import('jssip')) => {
      setLine('connecting');
      setLineError('');
      const socket = new JsSIP.WebSocketInterface(cfg.sip.ws_uri);
      const ua = new JsSIP.UA({
        sockets: [socket],
        uri: `sip:${cfg.sip.username}@${cfg.sip.domain}`,
        authorization_user: cfg.sip.username,
        password: cfg.sip.password,
        display_name: cfg.sip.display_name,
        register: true,
        register_expires: 300,
        session_timers: false,
        user_agent: 'Browser phone',
      });
      ua.on('registered', () => {
        setLine('ready');
        setLineError('');
      });
      ua.on('registrationFailed', (e: any) => {
        setLine('failed');
        setLineError(
          e?.cause === 'Connection Error'
            ? 'Could not reach the phone system. Check your internet connection; if it keeps happening, the phone system is not ready for browser phones yet.'
            : `The phone system refused the browser phone (${e?.cause ?? 'unknown reason'}).`,
        );
      });
      ua.on('disconnected', () => setLine((l) => (l === 'ready' ? 'connecting' : l)));
      ua.on('newRTCSession', (e: any) => {
        if (e.originator !== 'remote') return;
        const session = e.session;
        if (sessionRef.current && waitingRef.current) {
          // A third call at once: busy, so it goes wherever the line sends a busy caller.
          session.terminate({ status_code: 486, reason_phrase: 'Busy Here' });
          return;
        }
        ringer.start(session);
        watch(session, 'in', '', Boolean(sessionRef.current));
      });
      ua.start();
      uaRef.current = ua;
    },
    [ringer, watch],
  );

  const connect = useCallback(async () => {
    const cfg = configRef.current;
    if (!cfg || uaRef.current) return;
    if (!cfg.sip.ws_uri) {
      setLine('failed');
      setLineError('No phone system address is set on this platform, so there is nowhere to connect.');
      return;
    }
    // The microphone first: without it a call connects and the other side hears nothing.
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((t) => t.stop());
    } catch {
      setLine('failed');
      setLineError('The browser did not allow the microphone. Allow it for this site (the icon in the address bar), then press Connect again.');
      return;
    }
    let JsSIP: typeof import('jssip');
    try {
      const mod: any = await import('jssip');
      JsSIP = (mod.default ?? mod) as typeof import('jssip');
    } catch {
      setLine('failed');
      setLineError('The browser phone could not be loaded. Reload the page and press Connect again.');
      return;
    }
    const locks = (navigator as any).locks;
    if (!locks?.request) {
      start(cfg, JsSIP);
      return;
    }
    // One tab holds the phone; ifAvailable answers at once rather than queueing.
    await new Promise<void>((resolve) => {
      locks.request('phonesystem-browser-phone', { ifAvailable: true }, (lock: unknown) => {
        if (!lock) {
          setLine('elsewhere');
          setLineError('Your browser phone is already open in another tab or window. Use that one, or close it and press Connect here.');
          resolve();
          return undefined;
        }
        start(cfg, JsSIP);
        resolve();
        return new Promise<void>((release) => {
          releaseLock.current = release;
        });
      });
    });
  }, [start]);

  const disconnect = useCallback(() => {
    // Nothing on the page ends a 911 call but Hang up. The button says so as well.
    if (phoneBusy('911')) return;
    sessionRef.current?.terminate?.();
    waitingRef.current?.terminate?.();
    stop();
    setLine('off');
    setLineError('');
    ringBack(0);
    leaveIfOver();
  }, [stop, ringBack]);

  // Signing out, or the phone being switched off on the server, stops it --
  // except during a 911 call, which nothing in the portal ends but the
  // people on it. The phone stops as soon as that call is over.
  const onEmergency = [call, waiting].some((c) => c?.emergency && c.phase !== 'ended');
  useEffect(() => {
    if (!status?.config && uaRef.current && !onEmergency) disconnect();
  }, [status?.config, disconnect, onEmergency]);
  useEffect(() => () => stop(), [stop]);
  // A tab in the background asks nothing else for an hour, and its phone could
  // go on being used after its person was signed out.
  const running = line === 'connecting' || line === 'ready';
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => {
      leaveIfOver();
      void askAboutSession({ background: true });
    }, CHECK_MS);
    return () => window.clearInterval(t);
  }, [running]);
  useEffect(() => {
    const leaving = () => stop();
    window.addEventListener('pagehide', leaving);
    return () => window.removeEventListener('pagehide', leaving);
  }, [stop]);

  // Leaving the page ends the call, and a reload is leaving it: asked first.
  // Not where the page goes by itself because the session is over.
  const inCall = Boolean((call && call.phase !== 'ended') || waiting);
  useEffect(() => {
    if (!inCall) return;
    const ask = (e: BeforeUnloadEvent) => {
      if (sessionOver() && !phoneBusy('911')) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [inCall]);

  const media = () => ({
    mediaConstraints: { audio: true, video: false },
    pcConfig: { iceServers: configRef.current?.sip.ice_servers ?? [] },
  });

  /**
   * Every way of calling a number from here goes through this. 911 and 933 at
   * once and always; anybody else only for a person who is still signed in,
   * because the phone stays on the switch after a 911 call when they are not.
   */
  const ifAllowed = async (target: string, go: () => void) => {
    setLineError((e) => (e === ONLY_911 ? '' : e));
    if (isEmergency(target) || (await stillSignedIn())) go();
    else setLineError(ONLY_911);
  };

  useEffect(() => onSessionOver(() => {
    if (!sessionOver()) setLineError((e) => (e === ONLY_911 ? '' : e));
  }), []);

  const dial = useCallback(
    (raw: string) => {
      const target = cleanDial(raw);
      if (!target) return;
      void ifAllowed(target, () => {
        const cfg = configRef.current;
        if (!cfg || !uaRef.current || sessionRef.current) return;
        const session = uaRef.current.call(`sip:${target}@${cfg.sip.domain}`, media());
        watch(session, 'out', target);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [watch],
  );

  /** The call in progress is put on hold, and the one beside it becomes the call. */
  const change = (next: any, current: any) => {
    sessionRef.current = next;
    waitingRef.current = current ?? null;
    setCalls((c) => ({ call: c.waiting, waiting: c.call && { ...c.call, held: true } }));
  };

  /** The keys pressed during a call, in the order they were pressed. */
  const keys = useRef(Promise.resolve());

  const ctx: Ctx = {
    status,
    line,
    lineError,
    call,
    waiting,
    ringBackUntil,
    onEmergency,
    connect,
    disconnect,
    dial,
    answer: () => {
      ringer.stop(sessionRef.current);
      sessionRef.current?.answer(media());
    },
    hangup: () => sessionRef.current?.terminate(),
    decline: () => {
      ringer.stop(sessionRef.current);
      sessionRef.current?.terminate({ status_code: 486, reason_phrase: 'Busy Here' });
    },
    answerWaiting: () => {
      ringer.stop(waitingRef.current);
      const next = waitingRef.current;
      if (!next) return;
      sessionRef.current?.hold?.();
      change(next, sessionRef.current);
      next.answer(media());
    },
    declineWaiting: () => {
      ringer.stop(waitingRef.current);
      waitingRef.current?.terminate({ status_code: 486, reason_phrase: 'Busy Here' });
    },
    toggleHold: () => {
      const s = sessionRef.current;
      if (!s) return;
      if (s.isOnHold().local) s.unhold();
      else s.hold();
    },
    toggleMute: () => {
      const s = sessionRef.current;
      if (!s) return;
      if (s.isMuted().audio) s.unmute({ audio: true });
      else s.mute({ audio: true });
    },
    dtmf: (tone: string) => {
      if (!/^[0-9*#]$/.test(tone)) return;
      const session = sessionRef.current;
      const send = () => {
        try {
          if (sessionRef.current === session) session?.sendDTMF(tone, { transportType: 'RFC2833' });
        } catch {
          // Not yet answered: nothing to send to.
        }
      };
      // * and # begin the switch's own transfer keys, which call a number, so they
      // are asked about like any other way of calling one. The keys after them
      // wait, or a code would arrive in another order.
      if (call?.emergency && call.direction === 'out') return send();
      keys.current = keys.current.then(async () => {
        if (/^[0-9]$/.test(tone) || (await stillSignedIn())) send();
        else setLineError(ONLY_911);
      });
    },
    transfer: (raw: string) => {
      const cfg = configRef.current;
      const target = cleanDial(raw);
      const session = sessionRef.current;
      // Not a dispatcher: to a number that is busy, that ends the 911 call.
      if (!cfg || !target || !session || emergencies.current.has(session)) return;
      // A blind transfer: the switch takes the caller to the number and this
      // phone's part of the call ends.
      //
      // The switch answers the REFER and reports how the new call went; this
      // end hangs up once it has been accepted, which is what lets the
      // switch drop this leg and leave the caller with the new party. A
      // refused transfer leaves the call as it was and says so.
      void ifAllowed(target, () => session.refer(`sip:${target}@${cfg.sip.domain}`, {
        eventHandlers: {
          accepted: () => {
            try {
              session.terminate();
            } catch {
              // Already ended by the switch.
            }
          },
          requestFailed: () => setLineError(`The transfer to ${target} was refused. The caller is still with you.`),
          failed: () => setLineError(`The transfer to ${target} did not go through. The caller is still with you.`),
        },
      }));
    },
  };

  // Refresh the status when the phone comes up, so the 911 state is current.
  useEffect(() => {
    if (line === 'ready') void qc.invalidateQueries({ queryKey: ['softphone'] });
  }, [line, qc]);

  return (
    <SoftphoneContext.Provider value={ctx}>
      {children}
      <audio ref={audioRef} autoPlay className="hidden" />
      {/* Read out as it changes, wherever in the portal the person is. */}
      <p role="status" className="sr-only">
        {call ? `${PHASE_WORDS[call.phase]}: ${call.remoteName || call.remote || 'unknown caller'}. ${call.endedReason ?? ''}` : ''}
        {waiting ? ` ${PHASE_WORDS.ringing}: ${waiting.remoteName || waiting.remote || 'unknown caller'}` : ''}
      </p>
    </SoftphoneContext.Provider>
  );
}

const fmtTime = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function useTicker(active: boolean) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setN((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [active]);
}

const PHASE_WORDS: Record<CallState['phase'], string> = {
  ringing: 'Incoming call',
  dialling: 'Calling…',
  early: 'Ringing…',
  up: 'Connected',
  ended: 'Call ended',
};

export const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

/** The keypad, for dialling and for tones during a call. */
export function Keypad({ onKey, disabled }: { onKey: (k: string) => void; disabled?: boolean }) {
  return (
    <div className="grid grid-cols-3 gap-2" role="group" aria-label="Keypad">
      {KEYS.map((k) => (
        <button
          key={k}
          type="button"
          disabled={disabled}
          onClick={() => onKey(k)}
          className="rounded-lg border border-slate-200 bg-white py-2.5 text-lg font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800"
        >
          {k}
        </button>
      ))}
    </div>
  );
}

/** The call in progress, wherever it is shown: on the Phone page and in the corner of every other page. */
export function CallPanel({ compact = false }: { compact?: boolean }) {
  const phone = useSoftphone();
  const [showKeys, setShowKeys] = useState(false);
  const [transferTo, setTransferTo] = useState<string | null>(null);
  const call = phone?.call ?? null;
  useTicker(call?.phase === 'up');
  if (!phone || !call) return null;
  const who = call.remoteName ? `${call.remoteName} (${call.remote})` : call.remote || 'Unknown caller';
  const address = phone.status?.config?.emergency;
  const noAddress = call.emergency && !address?.dispatchable;

  return (
    <div className={cx('space-y-3', compact ? '' : 'rounded-xl border border-slate-200 p-4 dark:border-neutral-800')}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">
            {PHASE_WORDS[call.phase]}
            {call.held && ' · on hold'}
            {call.muted && ' · muted'}
          </p>
          <p className="text-base font-semibold text-slate-900 dark:text-neutral-100">{who}</p>
          {call.endedReason && <p className="text-sm text-red-700 dark:text-red-400">{call.endedReason}</p>}
        </div>
        {call.phase === 'up' && call.startedAt && (
          <span className="tnum text-sm text-slate-600 dark:text-neutral-400">{fmtTime(Date.now() - call.startedAt)}</span>
        )}
      </div>
      {noAddress && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/50 dark:text-red-200">
          This browser phone has no registered 911 address. Tell the dispatcher where you are.
        </p>
      )}
      {call.emergency && call.direction === 'in' && (
        <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">You called 911 a short time ago. This may be the dispatcher ringing back.</p>
      )}
      {call.emergency && address?.dispatchable && (
        <p className="text-sm text-slate-700 dark:text-neutral-300">
          911 address of this browser phone: <strong>{address.address}</strong>. If you are somewhere else, tell the dispatcher.
        </p>
      )}
      {call.phase === 'ringing' ? (
        <div className="flex gap-2">
          <Button variant="primary" onClick={phone.answer}>Answer</Button>
          <Button onClick={phone.decline}>Decline</Button>
        </div>
      ) : call.phase !== 'ended' ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" onClick={phone.hangup}>Hang up</Button>
          <Button disabled={call.phase !== 'up'} onClick={phone.toggleHold}>{call.held ? 'Resume' : 'Hold'}</Button>
          <Button disabled={call.phase !== 'up'} onClick={phone.toggleMute}>{call.muted ? 'Unmute' : 'Mute'}</Button>
          <Button
            disabled={call.phase !== 'up'}
            onClick={() => {
              setShowKeys((v) => !v);
              // Some keys call a number, except on a call to 911. See dtmf.
              if (!(call.emergency && call.direction === 'out')) void stillSignedIn();
            }}
          >
            Keypad
          </Button>
          {!call.emergency && <Button disabled={call.phase !== 'up'} onClick={() => setTransferTo('')}>Transfer</Button>}
        </div>
      ) : null}
      <SessionOverNote />
      {showKeys && call.phase === 'up' && <Keypad onKey={phone.dtmf} />}
      {transferTo !== null && call.phase === 'up' && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (cleanDial(transferTo)) phone.transfer(transferTo);
            setTransferTo(null);
          }}
        >
          <label className="text-sm text-slate-600 dark:text-neutral-400" htmlFor="transfer-to">Transfer to</label>
          <input
            id="transfer-to"
            autoFocus
            inputMode="tel"
            value={transferTo}
            onChange={(e) => setTransferTo(e.target.value)}
            placeholder="Extension or number"
            className="w-44 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          />
          <Button type="submit" variant="primary">Transfer</Button>
          <Button type="button" onClick={() => setTransferTo(null)}>Cancel</Button>
        </form>
      )}
      {phone.waiting && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950/40">
          <p className="text-sm text-amber-900 dark:text-amber-100">
            {phone.waiting.phase === 'ringing' ? 'Another call: ' : 'On hold: '}
            {phone.waiting.remoteName || phone.waiting.remote || 'Unknown caller'}
          </p>
          {phone.waiting.phase === 'ringing' && (
            <div className="flex gap-2">
              <Button size="sm" variant="primary" onClick={phone.answerWaiting}>Answer, hold this one</Button>
              <Button size="sm" onClick={phone.declineWaiting}>Decline</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Why the page has stayed although the session is over, for as long as it does. */
export function SessionOverNote() {
  const phone = useSoftphone();
  const over = useSyncExternalStore(onSessionOver, sessionOver);
  if (!phone || !over) return null;
  const until = phone.ringBackUntil > Date.now() ? timeOfDay(new Date(phone.ringBackUntil).toISOString()) : '';
  const words = 'rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100';
  if (phone.call) {
    return (
      <p role="status" className={words}>
        {!phone.onEmergency
          ? 'Your session has ended. You can sign in again when this call is over.'
          : staysForRingBack()
            ? 'Your session has ended. This call goes on until you hang up, and 911 can ring this phone back for 30 minutes after you called it.'
            : 'You are signed out. This call goes on until you hang up. Then the browser phone disconnects, and 911 cannot ring it back.'}
      </p>
    );
  }
  return (
    <div role="status" className={cx('space-y-2', words)}>
      <p>
        {until
          ? `Your session has ended. This phone stays connected until ${until}, so that 911 can ring you back. It can call 911 and 933, and nothing else. Signing in here disconnects it; signing in from another tab does not.`
          : 'Your session has ended. Sign in again to continue.'}
      </p>
      <Button size="sm" onClick={goToSignIn}>Sign in now</Button>
    </div>
  );
}

/** The call, in the corner of every page that is not the Phone page. */
export function SoftphoneDock({ hidden }: { hidden?: boolean }) {
  const phone = useSoftphone();
  if (!phone?.call || hidden) return null;
  return (
    <div
      role="dialog"
      aria-label="Browser phone call"
      className="fixed bottom-4 right-4 z-50 w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-slate-200 bg-white p-4 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <CallPanel compact />
    </div>
  );
}

/** The browser phone's state as a badge. */
export function LineBadge({ line }: { line: LineState }) {
  const map: Record<LineState, ['good' | 'warning' | 'critical' | 'neutral', string]> = {
    off: ['neutral', 'not connected'],
    connecting: ['warning', 'connecting'],
    ready: ['good', 'ready for calls'],
    failed: ['critical', 'not connected'],
    elsewhere: ['warning', 'open in another tab'],
  };
  const [tone, label] = map[line];
  return <Badge tone={tone}>{label}</Badge>;
}

/** The 911 notice, shown before the browser phone is used for the first time. */
export function NoticeModal({ config, onClose, onAccepted }: { config: SoftphoneConfig; onClose: () => void; onAccepted: () => void }) {
  const qc = useQueryClient();
  const accept = useAction({
    request: () => post('/softphone/notice', { version: config.notice.version }),
    onDone: async () => {
      await qc.invalidateQueries({ queryKey: ['softphone'] });
      onAccepted();
    },
  });
  return (
    <Modal open title="Before you use the browser phone: 911" onClose={onClose}>
      <div className="space-y-3 text-sm text-slate-700 dark:text-neutral-300">
        {config.notice.text.map((p) => (
          <p key={p}>{p}</p>
        ))}
        <p className="font-medium">
          {config.emergency.dispatchable
            ? `Its 911 address now: ${config.emergency.address}.`
            : 'It has no registered 911 address yet.'}
        </p>
        <ErrorNote error={accept.error} />
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Not now</Button>
          <Button variant="primary" disabled={accept.isPending} onClick={() => accept.mutate(undefined)}>
            I understand
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// --------------------------------------------------------------- settings ---

type SettingsData = {
  enabled: boolean;
  switch_problems: string[];
  people: {
    id: number;
    name: string;
    email: string;
    extension: string | null;
    enabled: boolean;
    device: { id: number; status: string; dispatchable: boolean; notice_accepted: boolean } | null;
  }[];
};

/** Settings → Calls: the account's switch and each person's. */
export function SoftphoneSettingsCard({ tenant, canEdit }: { tenant: { id: number }; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };
  const key = ['softphone-settings', tenant.id];
  const { data } = useQuery({ queryKey: key, queryFn: () => api<SettingsData>(`/softphone/settings${qs(scoped)}`) });
  const account = useAction({
    request: (on: boolean) => put(`/softphone/settings${qs(scoped)}`, { enabled: on }),
    invalidate: [key, ['softphone']],
    success: (d: SettingsData) => (d.enabled ? 'The browser phone is on for this account' : 'The browser phone is off, and every browser phone on the account is disconnected'),
  });
  const person = useAction({
    request: ({ id, on }: { id: number; on: boolean }) => put(`/softphone/people/${id}${qs(scoped)}`, { enabled: on }),
    invalidate: [key, ['softphone']],
    success: (_d: SettingsData, v: { id: number; on: boolean }) => (v.on ? 'Switched on for them' : 'Switched off for them'),
  });
  if (!data) return <div className="p-5 text-sm text-slate-500">Loading…</div>;
  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={account.error || person.error} />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-900">
        <p className="text-sm text-slate-700 dark:text-neutral-300">
          The browser phone is <strong>{data.enabled ? 'on' : 'off'}</strong> for this account. Once on, switch it on for
          each person who should have one; they then use it from <strong>Browser phone</strong> in the menu. Each one is a
          device of that person, with its own 911 address.
        </p>
        {canEdit && (
          <Button disabled={account.isPending} onClick={() => account.mutate(!data.enabled)}>
            {data.enabled ? 'Turn it off' : 'Turn it on'}
          </Button>
        )}
      </div>
      {data.switch_problems.map((p) => (
        <p key={p} className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">{p}</p>
      ))}
      {data.enabled && (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {data.people.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                  {p.name}
                  {p.extension && <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">ext. {p.extension}</span>}
                </p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  {!p.extension
                    ? 'No line, so a browser phone would have nothing to ring.'
                    : !p.device
                      ? p.enabled ? 'Not set up yet.' : ''
                      : p.device.status !== 'active'
                        ? 'Set up, switched off.'
                        : p.device.dispatchable
                          ? 'Set up, with a registered 911 address.'
                          : 'Set up, with no registered 911 address.'}
                </p>
              </div>
              <Toggle
                checked={p.enabled}
                disabled={!canEdit || person.isPending || (!p.extension && !p.enabled)}
                onChange={(on: boolean) => person.mutate({ id: p.id, on })}
                label={p.enabled ? "On" : "Off"}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
