import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, holdPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { cleanDial, isEmergency, isTestCall } from '../lib/dial';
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
 * from each other every few seconds. The others say where it is open, and wait
 * to take over when that tab is closed.
 *
 * Once somebody has pressed Connect in a browser, the phone connects there by
 * itself whenever the portal is open, until they press Disconnect or connect it
 * in another browser. The server remembers which browser that is.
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
  /** The browser it was last connected in, by the name that browser made up; '' for none. */
  browser: string;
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
export type LineState = 'off' | 'connecting' | 'ready' | 'failed' | 'elsewhere' | 'moved';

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
  emergency: boolean;
  /** Placed to speak to somebody before the caller on hold is passed to them. */
  consult: boolean;
};

/** The call in progress, and a second one that is ringing or on hold beside it. */
type Calls = { call: CallState | null; waiting: CallState | null };

type Ctx = {
  status: SoftphoneStatus | undefined;
  line: LineState;
  lineError: string;
  call: CallState | null;
  waiting: CallState | null;
  /** What just happened to a call, where the panel alone would not say. */
  note: string;
  /** The browser will not play a ring until somebody has clicked on the page. */
  silent: boolean;
  /** A 911 or 933 call is up here. Nothing on the page ends it but Hang up. */
  onEmergency: boolean;
  /** What that call is, for a sentence: "911 call", or "911 test call" for 933. Empty without one. */
  emergencyCall: string;
  /** Nothing while a call is up: connecting again would end it. */
  connect: () => Promise<void>;
  /** Nothing while a 911 call is up. */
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
  /** Passes the caller on at once. */
  transfer: (number: string) => void;
  /** Puts the caller on hold and calls somebody, to be joined to the caller or not. */
  consult: (number: string) => void;
  /** Joins the caller on hold and the person called, and leaves them to it. */
  putThrough: () => void;
  /** Ends the call to the person asked and goes back to the caller. */
  takeBack: () => void;
  /** Holds the call in progress and goes on with the one on hold. */
  swap: () => void;
};

const SoftphoneContext = createContext<Ctx | null>(null);
export const useSoftphone = () => useContext(SoftphoneContext);

/**
 * Keyed by who is signed in, so a credential cached for one person can never
 * be read back for the next one in the same tab.
 */
const statusKey = (user: { id: number; is_staff?: boolean } | null | undefined) =>
  ['softphone', user ? `${user.is_staff ? 's' : 'u'}${user.id}` : ''];

/** The person's own browser phone, as the server sees it. Shared by the nav, the page and the provider. */
export function useSoftphoneStatus(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: statusKey(user),
    queryFn: () => api<SoftphoneStatus>('/softphone'),
    enabled,
    // The credential is in it; it is never written anywhere but memory.
    staleTime: 60_000,
  });
}

/** Why a call did not go through, for the person who made it. The library's own words are for the people who make phones. */
const WHY: Record<string, string> = {
  Busy: 'That line is busy',
  Rejected: 'The call was refused',
  Unavailable: 'Nobody can be reached there right now',
  'Not Found': 'That number cannot be called',
  'Address Incomplete': 'There is no such number, or it is not complete',
  'No Answer': 'Nobody answered',
  Expires: 'Nobody answered',
  'Request Timeout': 'The phone system did not answer',
  'Connection Error': 'The connection to the phone system was lost',
  'RTP Timeout': 'The connection to the phone system was lost',
  'User Denied Media Access': 'The browser did not allow the microphone',
};
const whyOver = (cause: unknown, direction: 'in' | 'out') => {
  if (!cause || cause === 'Terminated' || cause === 'Bye') return '';
  if (cause === 'Canceled') return direction === 'in' ? 'They hung up before you answered' : '';
  return WHY[String(cause)] ?? 'The call did not go through';
};

/**
 * What the switch says of a transfer it could not finish. With the first ones
 * it never let go of the caller. With the others the caller had already left
 * this phone, for a number that was busy or could not be reached.
 */
const STILL_HERE = [400, 403, 404, 500];
const GONE = [486, 503, 603];

/** What a call is called in a sentence. */
const nameOf = (c: { remote: string; remoteName: string } | null | undefined) => c?.remoteName || c?.remote || 'The caller';

const BROWSER_KEY = 'phonesystem.browserphone';
const OFF_KEY = 'phonesystem.browserphone.off';

/**
 * This browser's own name for itself, made once and kept, so that the server
 * can say which of somebody's browsers their phone is connected in. It opens
 * nothing.
 */
function browserName(): string {
  try {
    let id = localStorage.getItem(BROWSER_KEY);
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(BROWSER_KEY, id);
    }
    return id;
  } catch {
    return ''; // storage is blocked: Connect works, and has to be pressed each time
  }
}

/**
 * Whether Disconnect was the last thing pressed here. Kept in this browser as
 * well as on the server, for the time the server could not be told, and
 * because the other tabs hear of a change to it.
 */
const switchedOff = {
  get: () => {
    try {
      return localStorage.getItem(OFF_KEY) === '1';
    } catch {
      return false;
    }
  },
  set: (off: boolean) => {
    try {
      if (off) localStorage.setItem(OFF_KEY, '1');
      else localStorage.removeItem(OFF_KEY);
    } catch {
      // Nothing to remember it in.
    }
  },
};

/** The tabs of this browser agree about which of them is the phone, over this. */
const TABS = 'phonesystem-browser-phone';
/**
 * The switch asks every phone that is connected whether it is there, once a
 * minute. A phone that has not been asked for this long is not the one the
 * switch rings any more.
 */
const NOT_ASKED_MS = 100_000;
/** One question missed. Not proof, but enough to look before registering again. */
const MISSED_ONE_MS = 65_000;

/** A short ring, made in the browser, so no sound file has to be fetched or allowed. */
function makeRinger() {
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
  return {
    /**
     * Whether a ring would be heard. A page nobody has clicked on yet, which is
     * what a reload makes of it, may not play a sound in most browsers. Called
     * again from a click, it is what allows it.
     */
    async audible(): Promise<boolean> {
      try {
        ctx = ctx ?? new AudioContext();
        // Where it is not allowed, this waits for the click and does not answer.
        await Promise.race([ctx.resume(), new Promise((r) => window.setTimeout(r, 400))]);
        return ctx.state === 'running';
      } catch {
        return true; // no audio output at all, which a click does not change
      }
    },
    start() {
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
    stop() {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    },
  };
}

function remoteOf(session: any): { remote: string; remoteName: string } {
  const id = session?.remote_identity;
  return { remote: String(id?.uri?.user ?? ''), remoteName: String(id?.display_name ?? '') };
}

/**
 * Runs the phone. Renders its children unchanged; the call panel is
 * <SoftphoneDock />, placed by the layout.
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
  const [note, setNote] = useState('');
  const [silent, setSilent] = useState(false);

  const uaRef = useRef<any>(null);
  const sessionRef = useRef<any>(null);
  const waitingRef = useRef<any>(null);
  // Speaking to somebody before passing a caller on: the call to them, and
  // what is being done about it.
  const consultRef = useRef<any>(null);
  const names = useRef(new WeakMap<object, string>());
  /** What to say once both are joined; empty when nobody is being put through. */
  const joining = useRef('');
  const takingBack = useRef(false);
  /** The call whose caller left for a number that could not be reached. */
  const passedAway = useRef<any>(null);
  const emergencyUp = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ringer = useMemo(makeRinger, []);
  const releaseLock = useRef<(() => void) | null>(null);
  const tabs = useRef<BroadcastChannel | null>(null);
  // Connect was pressed here, and the server has not been told yet; and the
  // phone this tab has already tried to connect by itself.
  const claiming = useRef(false);
  const triedFor = useRef<number | null>(null);
  // This tab waiting for its turn, while another one is the phone.
  const queued = useRef<AbortController | null>(null);
  const lastAsked = useRef(0);
  const stillMine = useRef<() => void>(() => undefined);
  const configRef = useRef<SoftphoneConfig | null>(null);
  configRef.current = status?.config ?? null;
  const deviceId = status?.config?.device_id ?? null;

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
   * that one is the call now. Without this a caller on hold would have
   * nothing on the page to be picked up again with.
   */
  const promote = useCallback(() => {
    const next = waitingRef.current;
    if (!next || sessionRef.current) return;
    sessionRef.current = next;
    waitingRef.current = null;
    setCalls((c) => ({ call: c.waiting, waiting: null }));
    if (next.isEstablished()) {
      if (takingBack.current) next.unhold();
      playRemote(next);
    } else {
      ringer.start();
    }
    takingBack.current = false;
  }, [playRemote, ringer]);

  const watch = useCallback(
    (session: any, direction: 'in' | 'out', target: string, asWaiting = false) => {
      const id = String(session.id ?? Math.random());
      const ident = direction === 'in' ? remoteOf(session) : { remote: target, remoteName: '' };
      names.current.set(session, nameOf(ident));
      const initial: CallState = {
        id,
        direction,
        phase: direction === 'in' ? 'ringing' : 'dialling',
        ...ident,
        held: false,
        muted: false,
        startedAt: null,
        endedReason: '',
        emergency: isEmergency(target),
        consult: consultRef.current === session,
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
      const joined = () => {
        if (!joining.current || sessionRef.current || waitingRef.current) return;
        setNote(joining.current);
        joining.current = '';
      };
      const finish = (e: any) => {
        if (direction === 'in') ringer.stop();
        const reason = whyOver(e?.cause, direction);
        const consulted = consultRef.current;
        const isConsult = consulted === session;
        if (isConsult) consultRef.current = null;
        if (waitingRef.current === session) {
          waitingRef.current = null;
          // The one on hold has gone. If it was being passed on, there is
          // nobody left to pass on, and the other call is a call like any other.
          setCalls((c) => ({ call: c.call && { ...c.call, consult: false }, waiting: null }));
          if (consulted && !isConsult) {
            consultRef.current = null;
            if (!joining.current) setNote(`${names.current.get(session)} hung up while on hold.`);
          }
          joined();
          return;
        }
        if (sessionRef.current === session) sessionRef.current = null;
        if (waitingRef.current && !joining.current) {
          if (isConsult && !takingBack.current) {
            const held = names.current.get(waitingRef.current);
            setNote(`${names.current.get(session)}: ${reason ? reason[0].toLowerCase() + reason.slice(1) : 'that call is over'}. ${held} is still on hold.`);
          }
          promote();
          return;
        }
        const lost = passedAway.current === session;
        update({ phase: 'ended', endedReason: joining.current || lost ? '' : reason });
        // Left on the panel briefly, so "Busy" or "Rejected" is read rather than flashed.
        window.setTimeout(() => setCalls((c) => (c.call?.id === id ? { ...c, call: null } : c)), lost ? 10_000 : reason || joining.current ? 4000 : 1200);
        joined();
      };
      session.on('ended', finish);
      session.on('failed', finish);
    },
    [playRemote, promote, ringer],
  );

  const stop = useCallback(() => {
    ringer.stop();
    setSilent(false);
    queued.current?.abort();
    queued.current = null;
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
        lastAsked.current = Date.now();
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
      // Asked whether this phone is there. The library answers it.
      ua.on('newOptions', () => {
        lastAsked.current = Date.now();
      });
      // Registering again takes the phone back from whichever browser has it.
      ua.on('registrationExpiring', () => {
        if (Date.now() - lastAsked.current > MISSED_ONE_MS) stillMine.current();
        else ua.register();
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
        ringer.start();
        watch(session, 'in', '', Boolean(sessionRef.current));
      });
      ua.start();
      uaRef.current = ua;
    },
    [ringer, watch],
  );

  /**
   * Runs the phone in this tab, or waits for its turn while another tab has
   * it. `take` asks the other tab to hand it over, which it does unless it has
   * a call.
   */
  const startInOneTab = useCallback(
    async (JsSIP: typeof import('jssip'), take: boolean) => {
      const begin = () => {
        if (!uaRef.current && configRef.current) start(configRef.current, JsSIP);
      };
      const locks = (navigator as any).locks;
      if (!locks?.request) {
        begin();
        return;
      }
      // Whoever holds the lock is the phone; it is let go by stop(), or by the tab closing.
      const held = (lock: unknown) => {
        if (!lock) return false;
        queued.current = null;
        // Its turn, because the phone was disconnected in the tab that had it.
        if (switchedOff.get()) {
          setLine('off');
          return false;
        }
        begin();
        return new Promise<void>((release) => {
          releaseLock.current = release;
        });
      };
      let got = false;
      await new Promise<void>((resolve) => {
        void locks.request(TABS, { ifAvailable: true }, (lock: unknown) => {
          got = Boolean(lock);
          resolve();
          return held(lock);
        });
      });
      if (got || queued.current) return;
      setLine('elsewhere');
      setLineError('');
      const wait = new AbortController();
      queued.current = wait;
      const inTurn = locks.request(TABS, { signal: wait.signal }, async (lock: unknown) => {
        // The tab before this one may have stood back because the phone went to
        // another browser, and then it is not this one's either.
        if (!claiming.current) {
          await qc.refetchQueries({ queryKey: statusKey(user) });
          const now = qc.getQueryData<SoftphoneStatus>(statusKey(user))?.config?.browser;
          if (now && browserName() && now !== browserName() && !claiming.current) {
            queued.current = null;
            setLine('moved');
            return false;
          }
        }
        // Not waiting any more: stopped while asking.
        return queued.current === wait ? held(lock) : false;
      });
      inTurn.catch(() => undefined); // not waiting any more
      if (take) tabs.current?.postMessage('hand it over');
    },
    [qc, start, user],
  );

  /** Loads the phone itself, the first time it is needed, and says so if that fails. */
  const load = useCallback(async () => {
    try {
      const mod: any = await import('jssip');
      return (mod.default ?? mod) as typeof import('jssip');
    } catch {
      setLine('failed');
      setLineError('The browser phone could not be loaded. Reload the page and press Connect again.');
      return null;
    }
  }, []);

  /** Tells the server that this browser is the one, or no longer is. Never waited for and never in the way of a call. */
  const tellServer = useCallback(
    (connected: boolean) => {
      const browser = browserName();
      if (!browser) return;
      claiming.current = connected;
      void post('/softphone/browser', { browser, connected })
        .then(() => qc.invalidateQueries({ queryKey: ['softphone'] }))
        .then(() => {
          claiming.current = false;
          if (connected) tabs.current?.postMessage('connected');
        })
        .catch(() => undefined);
    },
    [qc],
  );

  // Pressed by a person, as against connecting by itself further down.
  const connect = useCallback(async () => {
    const cfg = configRef.current;
    if (!cfg || line === 'connecting' || line === 'ready') return;
    // A phone that was refused can have a call up all the same: the switch turned
    // the registration down in the middle of it. Below, that phone is stopped, and
    // the call with it, and it could be one to 911.
    if (emergencyUp.current || sessionRef.current || waitingRef.current) return;
    // One that was refused is still there, and would keep a new one from starting.
    if (uaRef.current) stop();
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
    const JsSIP = await load();
    if (!JsSIP) return;
    switchedOff.set(false);
    triedFor.current = cfg.device_id;
    tellServer(true);
    if (queued.current) {
      tabs.current?.postMessage('hand it over');
      return;
    }
    await startInOneTab(JsSIP, true);
  }, [line, load, startInOneTab, stop, tellServer]);

  const drop = useCallback(() => {
    sessionRef.current?.terminate?.();
    waitingRef.current?.terminate?.();
    stop();
    setLine('off');
    setLineError('');
  }, [stop]);

  const disconnect = useCallback(() => {
    // Nothing on the page ends a 911 call but Hang up. The button says so as well.
    if (emergencyUp.current) return;
    switchedOff.set(true);
    tellServer(false);
    drop();
  }, [drop, tellServer]);

  // After a reload, or in a tab opened later: connected without being asked,
  // where Connect was the last thing pressed in this browser. Tried once: a
  // phone the switch refuses is for the person to look at, and a browser that
  // kept trying would have its address shut out.
  const claimed = status?.config?.browser ?? '';
  const mayByItself = Boolean(status?.config?.notice.accepted && status.config.sip.ws_uri);
  const mine = Boolean(claimed) && claimed === browserName();
  const [returned, setReturned] = useState(0);
  useEffect(() => {
    if (!mine || !mayByItself || deviceId === null || triedFor.current === deviceId) return;
    if (uaRef.current || queued.current || switchedOff.get() || !(navigator as any).locks?.request) return;
    triedFor.current = deviceId;
    void (async () => {
      let microphone = 'granted';
      try {
        microphone = (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state;
      } catch {
        // A browser that does not say. It asks when a call is answered.
      }
      if (microphone === 'denied') {
        setLine('failed');
        setLineError('The browser does not allow the microphone for this site. Allow it (the icon in the address bar), then press Connect.');
        return;
      }
      const JsSIP = await load();
      if (!JsSIP || uaRef.current || queued.current || switchedOff.get()) return;
      await startInOneTab(JsSIP, false);
    })();
  }, [mine, mayByItself, deviceId, returned, load, startInOneTab]);
  // The browser's Back button can bring a page back as it was left, with its
  // phone stopped by the leaving.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      triedFor.current = null;
      setLine('off');
      setReturned((n) => n + 1);
    };
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  // Told that the phone is somebody else's to run: another browser's, because
  // Connect was pressed there. A call goes on to its end first.
  const inCall = Boolean((call && call.phase !== 'ended') || waiting);
  const running = line === 'ready' || line === 'connecting';
  useEffect(() => {
    if (!running || inCall || !claimed || mine || claiming.current || !browserName()) return;
    stop();
    setLine('moved');
    setLineError('');
  }, [running, inCall, claimed, mine, stop]);

  // The switch keeps one registration for this phone and does not tell the
  // browser that lost it. What it does is ask the one it has, every minute,
  // whether it is there. Not asked for a while: find out from the server whose
  // it is now, and register again if it is still ours, which is also what a
  // computer that has been asleep needs. Nothing is fetched otherwise, so that
  // an open page nobody is at still signs out on time.
  stillMine.current = () => {
    lastAsked.current = Date.now();
    void qc.refetchQueries({ queryKey: statusKey(user) }).then(() => {
      // Read from the answer and not from the page, which has not been drawn
      // with it yet. No answer at all: it was ours last, and stays so.
      const now = qc.getQueryData<SoftphoneStatus>(statusKey(user))?.config;
      if (now && uaRef.current && (!now.browser || !browserName() || now.browser === browserName())) uaRef.current.register();
    });
  };
  useEffect(() => {
    if (line !== 'ready') return;
    const t = window.setInterval(() => {
      if (Date.now() - lastAsked.current > NOT_ASKED_MS && !sessionRef.current) stillMine.current();
    }, 20_000);
    return () => window.clearInterval(t);
  }, [line]);

  // A ring that cannot be heard is said, and the first click anywhere cures it.
  useEffect(() => {
    if (line !== 'ready') return;
    let over = false;
    const check = () => void ringer.audible().then((ok) => !over && setSilent(!ok));
    check();
    window.addEventListener('pointerdown', check);
    window.addEventListener('keydown', check);
    return () => {
      over = true;
      window.removeEventListener('pointerdown', check);
      window.removeEventListener('keydown', check);
    };
  }, [line, ringer]);

  // The other tabs: one asks for the phone, or Disconnect was pressed in one.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(TABS);
    tabs.current = channel;
    channel.onmessage = (e) => {
      if (e.data === 'on a call') {
        if (queued.current) setLineError('There is a call on it in the other tab. End that one first.');
        return;
      }
      // Connect was pressed in one of them: the rest wait to take over from it.
      if (e.data === 'connected' && !uaRef.current && !queued.current) {
        triedFor.current = null;
        void qc.invalidateQueries({ queryKey: ['softphone'] }).then(() => setReturned((n) => n + 1));
      }
      if (e.data !== 'hand it over') return;
      if (uaRef.current && (sessionRef.current || waitingRef.current)) {
        channel.postMessage('on a call');
        return;
      }
      if (!uaRef.current && !queued.current) return;
      // Everybody but the tab that asked stands back, and queues again behind it.
      stop();
      setLine('elsewhere');
      window.setTimeout(() => {
        if (switchedOff.get() || uaRef.current || queued.current) return;
        void load().then((JsSIP) => JsSIP && startInOneTab(JsSIP, false));
      }, 1000);
    };
    const changed = (e: StorageEvent) => {
      if (e.key !== OFF_KEY || e.newValue !== '1' || sessionRef.current) return;
      drop();
    };
    window.addEventListener('storage', changed);
    return () => {
      tabs.current = null;
      channel.close();
      window.removeEventListener('storage', changed);
    };
  }, [drop, load, qc, startInOneTab, stop]);

  // Signing out, or the phone being switched off on the server, stops it --
  // except during a 911 call, which nothing in the portal ends but the
  // people on it. Both wait, and happen as soon as that call is over.
  const onEmergency = Boolean((call?.emergency && call.phase !== 'ended') || waiting?.emergency);
  emergencyUp.current = onEmergency;
  const emergencyCall = !onEmergency ? '' : isTestCall((call?.emergency && call.phase !== 'ended' ? call : waiting)?.remote ?? '') ? '911 test call' : '911 call';
  useEffect(() => {
    if (!onEmergency) return;
    holdPage(true);
    return () => holdPage(false);
  }, [onEmergency]);
  useEffect(() => {
    if (status && !status.config) triedFor.current = null;
    if (status && !status.config && (uaRef.current || queued.current) && !onEmergency) drop();
  }, [status, drop, onEmergency]);
  useEffect(() => () => stop(), [stop]);
  useEffect(() => {
    const leaving = () => stop();
    window.addEventListener('pagehide', leaving);
    return () => window.removeEventListener('pagehide', leaving);
  }, [stop]);
  // Leaving the page ends the call, and a reload is leaving it: asked first.
  useEffect(() => {
    if (!inCall) return;
    const ask = (e: BeforeUnloadEvent) => {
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

  /** Ends a call the switch may have ended already. */
  const end = (session: any) => {
    try {
      if (!session.isEnded()) session.terminate();
    } catch {
      // It had.
    }
  };

  /** Places a call and makes it the call in progress. */
  const place = useCallback(
    (target: string, consult: boolean) => {
      const cfg = configRef.current;
      if (!cfg || !uaRef.current) return;
      const session = uaRef.current.call(`sip:${target}@${cfg.sip.domain}`, media());
      if (consult) consultRef.current = session;
      watch(session, 'out', target);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [watch],
  );

  const dial = useCallback(
    (raw: string) => {
      const target = cleanDial(raw);
      if (!target || sessionRef.current) return;
      setNote('');
      place(target, false);
    },
    [place],
  );

  /** The call in progress is put on hold, and the one beside it becomes the call. */
  const change = (next: any, current: any) => {
    sessionRef.current = next;
    waitingRef.current = current ?? null;
    setCalls((c) => ({ call: c.waiting, waiting: c.call && { ...c.call, held: true } }));
  };

  const ctx: Ctx = {
    status,
    line,
    lineError,
    call,
    waiting,
    note,
    silent,
    onEmergency,
    emergencyCall,
    connect,
    disconnect,
    dial,
    answer: () => {
      ringer.stop();
      setNote('');
      sessionRef.current?.answer(media());
    },
    hangup: () => sessionRef.current?.terminate(),
    decline: () => {
      ringer.stop();
      sessionRef.current?.terminate({ status_code: 486, reason_phrase: 'Busy Here' });
    },
    answerWaiting: () => {
      ringer.stop();
      const next = waitingRef.current;
      if (!next) return;
      setNote('');
      sessionRef.current?.hold?.();
      change(next, sessionRef.current);
      next.answer(media());
    },
    declineWaiting: () => {
      ringer.stop();
      waitingRef.current?.terminate({ status_code: 486, reason_phrase: 'Busy Here' });
    },
    toggleHold: () => {
      const s = sessionRef.current;
      if (!s) return;
      setNote('');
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
      try {
        // A tenth of a second between two of them. Half a second, which is
        // what the library does otherwise, makes a code of two or three keys
        // so slow that the phone system no longer takes it for one.
        sessionRef.current?.sendDTMF(tone, { transportType: 'RFC2833', duration: 100, interToneGap: 100 });
      } catch {
        // Not yet answered: nothing to send to.
      }
    },
    transfer: (raw: string) => {
      const cfg = configRef.current;
      const target = cleanDial(raw);
      if (!cfg || !target || !sessionRef.current) return;
      setNote('');
      // A blind transfer: the switch takes the caller to the number and this
      // phone's part of the call ends.
      //
      // The switch answers the REFER and reports how the new call went; this
      // end hangs up once it has been accepted, which is what lets the
      // switch drop this leg and leave the caller with the new party. A
      // refused transfer leaves the call as it was and says so.
      const session = sessionRef.current;
      session.refer(`sip:${target}@${cfg.sip.domain}`, {
        eventHandlers: {
          accepted: () => end(session),
          requestFailed: () => setNote(`The transfer to ${target} was refused. The caller is still with you.`),
          failed: (e: any) => {
            const code = Number(e?.status_line?.status_code);
            if (STILL_HERE.includes(code)) {
              setNote(`The transfer to ${target} did not go through. The caller is still with you.`);
              return;
            }
            const gone = GONE.includes(code);
            setNote(
              gone
                ? `${names.current.get(session)} was passed on to ${target}, but the call could not be connected there, and they are no longer on the line. Ring them back.`
                : `The transfer to ${target} did not go through. If you no longer hear the caller, ring them back.`,
            );
            // Nobody is left at the other end of this call.
            if (gone) {
              passedAway.current = session;
              end(session);
            }
          },
        },
      });
    },
    consult: (raw: string) => {
      const target = cleanDial(raw);
      const caller = sessionRef.current;
      if (!target || !caller?.isEstablished() || waitingRef.current) return;
      setNote('');
      if (!caller.isOnHold().local) caller.hold();
      waitingRef.current = caller;
      sessionRef.current = null;
      setCalls((c) => ({ call: null, waiting: c.call && { ...c.call, held: true } }));
      try {
        place(target, true);
      } catch {
        setNote(`${target} cannot be called.`);
      }
      // Nothing was placed: the caller is the call again, still on hold.
      if (!sessionRef.current) promote();
    },
    putThrough: () => {
      const cfg = configRef.current;
      const colleague = consultRef.current;
      const caller = colleague === sessionRef.current ? waitingRef.current : sessionRef.current;
      if (!cfg || !colleague?.isEstablished() || !caller?.isEstablished() || joining.current) return;
      const [from, to] = [names.current.get(caller), names.current.get(colleague)];
      joining.current = `${from} was put through to ${to}.`;
      setNote('');
      // The caller's call is told to take the place of ours in the other one.
      // The switch joins the two and then ends both of our ends. Until it has,
      // nothing is hung up here: whatever goes wrong, both are still with us.
      const refused = () => {
        joining.current = '';
        setNote(`${from} could not be put through to ${to}. Both are still with you.`);
        // One of them may have hung up in the meantime.
        promote();
      };
      caller.refer(colleague.remote_identity.uri.toString(), {
        replaces: colleague,
        eventHandlers: {
          accepted: () => {
            end(colleague);
            end(caller);
          },
          requestFailed: refused,
          failed: refused,
        },
      });
    },
    takeBack: () => {
      const colleague = consultRef.current;
      if (!colleague) return;
      setNote('');
      takingBack.current = colleague === sessionRef.current;
      end(colleague);
    },
    swap: () => {
      const [current, next] = [sessionRef.current, waitingRef.current];
      if (!current?.isEstablished() || !next?.isEstablished()) return;
      setNote('');
      if (!current.isOnHold().local) current.hold();
      if (next.isOnHold().local) next.unhold();
      change(next, current);
      playRemote(next);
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
  const { waiting } = phone;
  const who = call.remoteName ? `${call.remoteName} (${call.remote})` : call.remote || 'Unknown caller';
  const noAddress = call.emergency && !phone.status?.config?.emergency.dispatchable;
  const up = call.phase === 'up';
  const bothUp = up && waiting?.phase === 'up';
  // Somebody was called to be asked first: which of the two is being passed on, and to whom.
  const consulting = Boolean(waiting && (call.consult || waiting.consult));
  const caller = waiting?.consult ? call : waiting;
  const colleague = waiting?.consult ? waiting : call;

  return (
    <div className={cx('space-y-3', compact ? '' : 'rounded-xl border border-slate-200 p-4 dark:border-neutral-800')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">
            {PHASE_WORDS[call.phase]}
            {call.held && ' · on hold'}
            {call.muted && ' · muted'}
          </p>
          <p className="break-words text-base font-semibold text-slate-900 dark:text-neutral-100">{who}</p>
          {call.endedReason && <p className="text-sm text-red-700 dark:text-red-400">{call.endedReason}</p>}
        </div>
        {up && call.startedAt && (
          <span className="tnum text-sm text-slate-600 dark:text-neutral-400">{fmtTime(Date.now() - call.startedAt)}</span>
        )}
      </div>
      {phone.note && (
        <p role="status" className="rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-800 dark:bg-neutral-800 dark:text-neutral-100">
          {phone.note}
        </p>
      )}
      {noAddress && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/50 dark:text-red-200">
          This browser phone has no registered 911 address. Tell the dispatcher where you are.
        </p>
      )}
      {call.phase === 'ringing' ? (
        <div className="flex gap-2">
          <Button variant="primary" onClick={phone.answer}>Answer</Button>
          <Button onClick={phone.decline}>Decline</Button>
        </div>
      ) : call.phase !== 'ended' ? (
        <div className="flex flex-wrap gap-2">
          {/* While somebody is being asked, the button in this place goes back
              to the caller: pressing Hang up to finish a transfer is a habit
              from desk phones, and here it would not finish it. */}
          {!(consulting && call.consult && !call.emergency) && <Button variant="danger" onClick={phone.hangup}>Hang up</Button>}
          {!consulting && <Button disabled={!up} onClick={phone.toggleHold}>{call.held ? 'Resume' : 'Hold'}</Button>}
          <Button disabled={!up} onClick={phone.toggleMute}>{call.muted ? 'Unmute' : 'Mute'}</Button>
          <Button disabled={!up} onClick={() => setShowKeys((v) => !v)}>Keypad</Button>
          {!consulting && <Button disabled={!up} onClick={() => setTransferTo('')}>Transfer</Button>}
        </div>
      ) : null}
      {showKeys && up && <Keypad onKey={phone.dtmf} />}
      {transferTo !== null && up && !consulting && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (cleanDial(transferTo) && !call.emergency) phone.transfer(transferTo);
            setTransferTo(null);
          }}
        >
          <label className="block text-sm text-slate-600 dark:text-neutral-400" htmlFor="transfer-to">Transfer to</label>
          <input
            id="transfer-to"
            autoFocus
            inputMode="tel"
            autoComplete="off"
            value={transferTo}
            onChange={(e) => setTransferTo(e.target.value)}
            placeholder="Extension or number"
            className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="primary"
              disabled={!cleanDial(transferTo) || Boolean(waiting)}
              onClick={() => {
                phone.consult(transferTo);
                setTransferTo(null);
              }}
            >
              Speak to them first
            </Button>
            {/* Not a dispatcher: to a number that is busy, that ends the 911 call. */}
            {!call.emergency && <Button type="submit" disabled={!cleanDial(transferTo)}>Transfer now</Button>}
            <Button type="button" onClick={() => setTransferTo(null)}>Cancel</Button>
          </div>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {waiting
              ? 'You have another call beside this one. Finish it to speak to somebody first.'
              : 'Speaking first keeps the caller on hold with music until you put them through or take them back.'}
          </p>
        </form>
      )}
      {waiting && (
        <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950/40">
          <p className="text-sm text-amber-900 dark:text-amber-100">
            {waiting.phase === 'ringing' ? 'Another call: ' : 'On hold: '}
            {waiting.remoteName || waiting.remote || 'Unknown caller'}
          </p>
          <div className="flex flex-wrap gap-2">
            {waiting.phase === 'ringing' && (
              <>
                <Button size="sm" variant="primary" onClick={phone.answerWaiting}>Answer, hold this one</Button>
                <Button size="sm" onClick={phone.declineWaiting}>Decline</Button>
              </>
            )}
            {consulting && (
              <>
                <Button size="sm" variant="primary" disabled={!bothUp} onClick={phone.putThrough}>
                  Put {nameOf(caller)} through
                </Button>
                {!colleague.emergency && (
                  <Button size="sm" onClick={phone.takeBack}>
                    {call.consult ? `Go back to ${nameOf(caller)}` : `Drop ${nameOf(colleague)}`}
                  </Button>
                )}
              </>
            )}
            {bothUp && (
              <Button size="sm" onClick={phone.swap}>
                Hold this one, talk to {nameOf(waiting)}
              </Button>
            )}
          </div>
          {consulting && colleague.emergency && (
            <p className="text-xs text-amber-900 dark:text-amber-100">
              The dispatcher was given this phone’s number and address, not the caller’s. Say where the caller is.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Under the header, once Sign out was pressed during a call to 911 or 933. */
export function SignOutWaits() {
  const phone = useSoftphone();
  return (
    <>You are on a {phone?.emergencyCall || '911 call'}, and signing out would end it. You will be signed out as soon as the call is over.</>
  );
}

/** The call, in the corner of every page that is not the Phone page. */
export function SoftphoneDock({ hidden }: { hidden?: boolean }) {
  const phone = useSoftphone();
  if (!phone || hidden) return null;
  if (!phone.call) return phone.silent ? <SilentNote corner /> : null;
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

/** After a reload the browser plays no sound until the page has been clicked on. The click itself is what cures it. */
export function SilentNote({ corner }: { corner?: boolean }) {
  return (
    <p
      role="status"
      className={cx(
        'rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100',
        corner && 'fixed bottom-4 right-4 z-40 w-[min(20rem,calc(100vw-2rem))] border border-amber-300 shadow-lg dark:border-amber-800',
      )}
    >
      Your browser phone is connected, and this browser will not ring out loud until you click anywhere on the page.
    </p>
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
    moved: ['warning', 'connected in another browser'],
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
          device of that person, with its own 911 address. It adds nothing to the bill. People who only have a phone are
          listed once their own web page is on, above.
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
