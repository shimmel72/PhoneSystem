import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth, ROLE_LABEL } from '../lib/auth';
import { useTenant } from '../lib/tenant';
import { useReseller } from '../lib/reseller';
import { Badge, Button, cx, Modal, StatusDot } from './ui';
import { PlatformCorner } from './Brand';
import { useTheme } from '../lib/theme';
import { SimulatedBanner } from './SimulatedBanner';
import { MaintenanceBanner } from './maintenance';
import { SoftphoneDock, useSoftphone, useSoftphoneStatus } from './softphone';
import { ClickToCallProvider } from './PhoneNumber';
import { RingNotice } from './RingNotice';
import { ChatWatcher } from './chat/watcher';
import { MyPresence, PresenceWatcher } from './presence';
import { useChatMe } from '../lib/chat';
import { usePresence } from '../lib/presence';
import { shownCount } from '../lib/chat-text';
import { useQuery } from '@tanstack/react-query';
import { api, onSessionOver, phoneBusy, sessionOver } from '../lib/api';
import { mayOpen } from '../lib/may';
import { Phone } from '../pages/Phone';

/** Which shell a section belongs to: the staff console, a customer's PBX, or both. */
type Mode = 'staff' | 'pbx' | 'both';

type NavItem = {
  to: string;
  label: string;
  icon: string;
  /** Who may see it at all. */
  roles?: string[];
  /** A capability it needs beyond the role -- see auth.tsx. */
  needs?: 'pricing' | 'softphone' | 'texting' | 'chat';
  /**
   * Only once the platform operator is inside a reseller. The operator has
   * no customers of their own, so "Accounts" means nothing to them until
   * they have said whose -- see lib/reseller.tsx.
   */
  insideReseller?: boolean;
};

export const NAV: { section: string; mode: Mode; items: NavItem[] }[] = [
  //
  // There is deliberately no "Home" entry here.
  //
  // Home is not one destination among the others -- it is the page a sign-in
  // lands on and the index every one of these links is also on. A tab for it
  // put the whole into the list beside its own parts, which is why it kept
  // reading as just another view. The way back is the mark at the top of this
  // sidebar, which is where every product on the web puts it and where people
  // click without being told.
  {
    section: 'Overview',
    mode: 'both',
    items: [
      // The charts, on their own route. Kept in the nav rather than only as a
      // tile: somebody who lives on this screen should not have to go via home
      // every time.
      { to: '/dashboard', label: 'Dashboard', icon: 'chart' },
    ],
  },
  {
    section: 'Platform',
    // Always reachable, in both shells. These are the operator's own tools and
    // have nothing to do with which customer is open -- hiding them inside a
    // customer stranded anyone who had entered one, because being inside is
    // remembered across reloads. A lockout with no error message.
    mode: 'both',
    items: [
      { to: '/resellers', label: 'Resellers', icon: 'building', roles: ['super_admin'] },
      // Platform only: both describe what it costs to carry a call, and a
      // rate deck is that per destination.
      { to: '/trunks', label: 'SIP trunks', icon: 'link', roles: ['super_admin'] },
      { to: '/rates', label: 'Wholesale rates', icon: 'tag', roles: ['super_admin'] },
      // Our call records against Telnyx's: what every call cost.
      { to: '/carrier-check', label: 'Carrier check', icon: 'chart', roles: ['super_admin'] },
      // Provisioning templates belong to the platform and to each reseller,
      // never to one customer's phone system, so the screen lives with the
      // operator's other tools. It was listed under Phone system as well, and
      // that read as a thing an account owned.
      { to: '/provisioning', label: 'Phone provisioning', icon: 'download',
        roles: ['super_admin', 'reseller_admin', 'reseller_tech'] },
      { to: '/tax', label: 'Tax rates', icon: 'percent', roles: ['super_admin', 'reseller_admin'] },
      // One jail protects the whole switch, and the banned list is a running
      // account of who is attacking the platform. Neither is a reseller's.
      { to: '/security', label: 'Security', icon: 'lock', roles: ['super_admin'] },
      // The customer, reseller and master agreements, read from the
      // server's own checkout. The operator's alone.
      { to: '/agreements', label: 'Agreements', icon: 'list', roles: ['super_admin'] },
      // Finding who placed a call when a carrier asks, and the numbers no
      // call may present. Reads every account's calls, so the operator's alone.
      { to: '/trust', label: 'Traceback & trust', icon: 'shield', roles: ['super_admin'] },
      // Filing dates, the outage log and lines by state: every account's.
      { to: '/filings', label: 'Filings', icon: 'list', roles: ['super_admin'] },
      // Every email the portal sends, rendered with sample data, so the
      // look of them can be checked before a customer sees one.
      { to: '/email-templates', label: 'Email templates', icon: 'mail', roles: ['super_admin'] },
      // The operator's own people, and each reseller's. Here rather than
      // under Customers because a staff login is not a customer's -- a
      // reseller admin administers a book of them and belongs to none.
      { to: '/staff', label: 'Staff logins', icon: 'users', roles: ['super_admin', 'reseller_admin'] },
      // Customers' requests for help, for the accounts this login looks after.
      { to: '/support', label: 'Support queue', icon: 'mail', roles: ['super_admin', 'reseller_admin', 'reseller_tech'] },
    ],
  },
  {
    section: 'Customers',
    mode: 'staff',
    items: [
      // Not the operator's: they reach an account through the reseller that
      // sells to it, because that is how it is sold, supported and billed.
      // The operator sees these too, but only inside a reseller, when they
      // are that reseller's.
      { to: '/customers', label: 'Accounts', icon: 'users', roles: ['super_admin', 'reseller_admin', 'reseller_tech'], insideReseller: true },
      // Above Plans and Invoices because quoting comes before either: it is
      // where a customer starts, and the only screen here about business
      // that does not exist yet.
      { to: '/quotes', label: 'Quotes', icon: 'quote', needs: 'pricing', roles: ['super_admin', 'reseller_admin', 'reseller_tech'], insideReseller: true },
      { to: '/plans', label: 'Plans', icon: 'layers', roles: ['super_admin', 'reseller_admin', 'reseller_tech'], insideReseller: true },
      { to: '/invoices', label: 'Invoices', icon: 'receipt', needs: 'pricing' },
      // What a Co-Op reseller has earned on what the platform collected from
      // their customers, and what they have been paid. For the operator it
      // is the list of who to pay.
      { to: '/payouts', label: 'Payouts', icon: 'card', needs: 'pricing', roles: ['super_admin', 'reseller_admin', 'reseller_tech'] },
    ],
  },
  {
    section: 'Phone system',
    mode: 'pbx',
    items: [
      // Users first, because it is where a person and their line are made --
      // Extensions was a separate tab and that split one job across two
      // screens, with nothing on either saying the first half was unfinished
      // without the second.
      { to: '/users', label: 'Users', icon: 'user' },
      // Everyone on the account can read it; it is the office phone list.
      { to: '/directory', label: 'Directory', icon: 'users' },
      // The platform's own shelf: the plans every reseller sells, and what a
      // seat on each costs them. Beside Users, because a seat on a plan is
      // what a user is billed as, and that is the question being asked when
      // somebody is inside an account looking at its people. Operator only;
      // a reseller's priced copy of the shelf is Plans under Customers.
      { to: '/plans', label: 'Subscription plans', icon: 'layers', roles: ['super_admin'] },
      { to: '/devices', label: 'Devices', icon: 'device' },
      // Only for somebody the browser phone is switched on for; see components/softphone.tsx.
      { to: '/phone', label: 'Browser phone', icon: 'phone', needs: 'softphone' },
      // Business texting: administrators and staff always (to set it up),
      // everybody else once it is on and they have a number to text from.
      { to: '/texting', label: 'Texting', icon: 'message', needs: 'texting' },
      // The account's own people to each other. Nothing of it anywhere until the
      // platform has made it available, and never for staff, who cannot read it.
      { to: '/chat', label: 'Chat', icon: 'chat', needs: 'chat' },
      // Separate hours for offices, teams and lines, and who is open now; everyone may read it.
      { to: '/opening-hours', label: 'Opening hours', icon: 'clock' },
      // Shared desk phones people sign in to; the account's administrators set them up.
      { to: '/hot-desks', label: 'Hot desks', icon: 'device', roles: ['super_admin', 'reseller_admin', 'reseller_tech', 'customer_admin'] },
      // Phone provisioning is not here: the templates belong to the platform
      // and to each reseller, so the screen lives under Platform.
      // Porting is not its own nav entry: it is reached from the Phone
      // numbers page, which is where you are when you want a number brought
      // in. /porting is still a route, so the link and any bookmark work.
      { to: '/numbers', label: 'Phone numbers', icon: 'hash' },
      { to: '/routing', label: 'Call routing', icon: 'shuffle' },
      // Beside routing because it is the decision taken just before it, and
      // separate because it is a list of exceptions rather than a flow.
      { to: '/call-blocking', label: 'Call blocking', icon: 'ban' },
      { to: '/conferences', label: 'Conference rooms', icon: 'users' },
      { to: '/resources', label: 'Resources', icon: 'layers' },
      { to: '/emergency', label: 'Emergency (E911)', icon: 'shield' },
      { to: '/live', label: 'Live calls', icon: 'activity' },
      { to: '/calls', label: 'Call history', icon: 'clock' },
      // Beside call history, because it answers the question somebody asks
      // while looking at a call they are unhappy with.
      { to: '/quality', label: 'Call quality', icon: 'gauge' },
      { to: '/voicemail', label: 'Voicemail', icon: 'voicemail' },
      { to: '/recordings', label: 'Call recordings', icon: 'mic' },
    ],
  },
  {
    section: 'Account',
    mode: 'both',
    items: [
      { to: '/billing', label: 'Billing', icon: 'card', roles: ['customer_admin', 'customer_user'] },
      // Administrators: it is every colleague's changes and the address each
      // came from. The API refuses a plain user too.
      { to: '/audit', label: 'Activity log', icon: 'list', roles: ['super_admin', 'reseller_admin', 'customer_admin'] },
      // Beside the activity log, because it is the same question asked from
      // the other end: the log is every event, this is what they add up to.
      { to: '/compliance', label: 'Data protection', icon: 'shield' },
      { to: '/settings', label: 'Settings', icon: 'cog' },
      { to: '/support', label: 'Get help', icon: 'activity', roles: ['customer_admin', 'customer_user'] },
    ],
  },
];

/**
 * The menu of somebody who only has a phone, on the web page of their own.
 *
 * A list of its own rather than the one above with things taken out: the
 * server answers a personal page about these and refuses everything else
 * (server/src/lib/personal-portal.js), so an entry added above must not turn
 * up here by default.
 */
const PERSONAL_NAV: typeof NAV = [
  {
    section: 'Your phone',
    mode: 'both',
    items: [
      { to: '/', label: 'My phone', icon: 'user' },
      { to: '/phone', label: 'Browser phone', icon: 'phone', needs: 'softphone' },
      { to: '/voicemail', label: 'Voicemail', icon: 'voicemail' },
      { to: '/calls', label: 'Call history', icon: 'clock' },
      { to: '/recordings', label: 'Call recordings', icon: 'mic' },
      { to: '/texting', label: 'Texting', icon: 'message', needs: 'texting' },
      { to: '/chat', label: 'Chat', icon: 'chat', needs: 'chat' },
      { to: '/directory', label: 'Directory', icon: 'users' },
      { to: '/settings', label: 'Password and sign-in', icon: 'cog' },
    ],
  },
];

const ICONS: Record<string, ReactNode> = {
  grid: <path d="M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z" />,
  chart: <path d="M3 3v18h18M7 15l4-4 3 3 5-6" />,
  building: <path d="M3 21h18M5 21V5a2 2 0 012-2h10a2 2 0 012 2v16M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2" />,
  users: <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />,
  user: <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 11a4 4 0 100-8 4 4 0 000 8z" />,
  message: <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />,
  chat: <path d="M14 9a2 2 0 01-2 2H6l-4 4V4a2 2 0 012-2h8a2 2 0 012 2zM18 9h2a2 2 0 012 2v11l-4-4h-6a2 2 0 01-2-2v-1" />,
  phone: <path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6A19.79 19.79 0 012.12 4.18 2 2 0 014.11 2h3a2 2 0 012 1.72c.13.96.36 1.9.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0122 16.92z" />,
  hash: <path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18" />,
  queue: <path d="M3 6h18M3 12h12M3 18h6M17 14l4 4-4 4" />,
  shuffle: <path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />,
  ban: <path d="M12 21a9 9 0 100-18 9 9 0 000 18zM5.6 5.6l12.8 12.8" />,
  gauge: <path d="M12 20a8 8 0 100-16 8 8 0 000 16zM12 12l4-4M3 12h2M19 12h2M12 3v2" />,
  activity: <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
  clock: <path d="M12 22a10 10 0 100-20 10 10 0 000 20zM12 6v6l4 2" />,
  card: <path d="M2 5h20v14H2zM2 10h20" />,
  receipt: <path d="M4 2v20l3-2 3 2 3-2 3 2 3-2V2l-3 2-3-2-3 2-3-2zM8 8h8M8 12h8M8 16h5" />,
  layers: <path d="M12 2L2 7l10 5 10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />,
  link: <path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71" />,
  tag: <path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01" />,
  list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />,
  mail: <path d="M4 4h16a2 2 0 012 2v12a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2zM22 6l-10 7L2 6" />,
  quote: <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M9 13h6M9 17h4" />,
  percent: <path d="M19 5L5 19M6.5 9a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM17.5 20a2.5 2.5 0 100-5 2.5 2.5 0 000 5z" />,
  device: <path d="M7 2h10a1 1 0 011 1v18a1 1 0 01-1 1H7a1 1 0 01-1-1V3a1 1 0 011-1zM11 18h2" />,
  download: <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" />,
  voicemail: <path d="M6 15a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM18 15a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM6 15h12" />,
  mic: <path d="M12 2a3 3 0 013 3v6a3 3 0 01-6 0V5a3 3 0 013-3zM19 10v1a7 7 0 01-14 0v-1M12 18v4M8 22h8" />,
  lock: <path d="M5 11h14v10H5zM8 11V7a4 4 0 018 0v4" />,
  shield: <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 8v4M12 16h.01" />,
  cog: <path d="M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6h.09A1.65 1.65 0 0010 3.09V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9v.09a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />,
};

const Icon = ({ name }: { name: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round"
    strokeLinejoin="round" className="h-4 w-4 shrink-0">
    {ICONS[name]}
  </svg>
);

export function Layout() {
  const { user, logout, canPrice, isPersonal, isPlatform } = useAuth();
  const tenant = useTenant();
  const reseller = useReseller();
  const navigate = useNavigate();
  const location = useLocation();
  const [dark, setDark] = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  // The session is over and the page has stayed for its browser phone, so that
  // is all it shows, wherever a click goes: nothing of the person who is signed
  // out can be looked through, and 911 can be called again.
  const onlyPhone = useSyncExternalStore(onSessionOver, sessionOver);

  if (!user) return null;

  // Whose name is over the door. The server decides, by the rule the emails
  // follow: the reseller's where the reseller is this person's provider, the
  // platform's everywhere else -- including under Co-Op and revenue share,
  // whatever brand name the reseller has typed.
  const own = user.brand && !user.brand.platform ? user.brand : null;

  // Two shells, one app. Staff see their own console -- customers, quotes,
  // pricing, reports -- until they enter a customer, and then they see that
  // customer's phone system and nothing of their own. Showing both at once
  // was the old arrangement, and it is why "which account am I changing?" was
  // a question you had to keep answering from a dropdown in the corner.
  const inPbx = tenant.entered;
  // Asked only by somebody on an account: staff never hold a browser phone.
  const { data: softphone } = useSoftphoneStatus(Boolean(user && !user.is_staff && user.tenant_id));
  // Whether a plain user has anything to text from; administrators always see the page.
  const { data: texting } = useQuery({
    queryKey: ['texting'],
    queryFn: () => api<{ enabled: boolean; numbers: unknown[] }>('/texting'),
    enabled: Boolean(user && !user.is_staff && user.tenant_id && user.role !== 'customer_admin'),
    staleTime: 60_000,
  });
  const { me: chat } = useChatMe();
  const presence = usePresence();
  const sections = (isPersonal ? PERSONAL_NAV : NAV).filter((s) => s.mode === 'both' || s.mode === (inPbx ? 'pbx' : 'staff'))
    .map((s) => ({
      ...s,
      // `roles` is who may see it; `needs` is a capability, which is how a
      // technician with pricing granted sees the commercial screens without
      // being listed as a different role.
      items: s.items.filter(
        (i) =>
          // Support, Billing and Read-only see what a full administrator does,
          // less the pages with nothing on them for their role.
          (!i.roles || i.roles.includes(isPlatform ? 'super_admin' : user.role)) &&
          mayOpen(i.to) &&
          (i.needs !== 'pricing' || canPrice) &&
          (i.needs !== 'softphone' || Boolean(softphone?.allowed || softphone?.device)) &&
          (i.needs !== 'texting' || user.is_staff || user.role === 'customer_admin' || Boolean(texting?.enabled && texting.numbers.length)) &&
          // Whoever can turn it on sees it while it is off.
          (i.needs !== 'chat' || Boolean(chat?.enabled || (chat?.allowed && chat.can_set_up))) &&
          (!i.insideReseller || !isPlatform || reseller.viewing),
      ),
    }))
    .filter((s) => s.items.length);

  return (
    // The numbers on every page are buttons that call them.
    <ClickToCallProvider>
    {chat?.enabled && <ChatWatcher userId={chat.user_id} unread={chat.unread_total} from={chat.last_event} />}
    {(chat?.enabled || presence) && <PresenceWatcher />}
    <div className="flex min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-white focus:px-3 focus:py-2 focus:text-sm focus:text-brand-700"
      >
        Skip to the page
      </a>
      {/* ------------------------------------------------------- sidebar --- */}
      <aside
        aria-label="Menu"
        className={cx(
          'fixed inset-y-0 left-0 z-40 w-60 shrink-0 overflow-y-auto border-r border-slate-200 bg-white',
          'transition-transform lg:static lg:translate-x-0',
          'dark:border-neutral-800 dark:bg-neutral-900',
          // Out of sight has to be out of reach of the Tab key as well.
          mobileOpen ? 'translate-x-0' : '-translate-x-full max-lg:invisible',
        )}
      >
        {/*
          Their reseller's logo or initial, where the reseller is their
          provider; the platform's mark for everyone else.
        */}
        {/*
          And the way home.

          There is no Home tab: the landing page is the index these links sit
          on, not one of them. So the mark carries it, which is where people
          already click -- and it is the one element on the page that is
          present in every state, including inside a customer's phone system
          where the console's own nav is not.
        */}
        <Link
          to="/"
          onClick={() => setMobileOpen(false)}
          aria-label="Home"
          className="flex items-center gap-2.5 rounded-lg px-5 py-4 transition hover:bg-slate-50 dark:hover:bg-neutral-800/60"
        >
          {own ? (
            <>
              {own.logo_url ? (
                // The reseller's uploaded logo, when they have one.
                <img
                  src={own.logo_url}
                  alt=""
                  className="h-8 w-8 shrink-0 rounded object-contain"
                />
              ) : (
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-bold text-white"
                  style={{ background: own.color || '#3b82f6' }}
                >
                  {own.name.slice(0, 1).toUpperCase()}
                </span>
              )}
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-neutral-50">{own.name}</p>
                <p className="truncate text-[11px] text-slate-500 dark:text-neutral-400">
                  {ROLE_LABEL[user.role]}
                </p>
              </div>
            </>
          ) : (
            <PlatformCorner subtitle={ROLE_LABEL[user.role]} />
          )}
        </Link>

        <nav className="px-3 pb-6">
          {sections.map((section) => (
            <div key={section.section} className="mb-4">
              <p className="px-2 pb-1 text-[10px] font-semibold tracking-wider text-slate-400 uppercase dark:text-neutral-500">
                {section.section}
              </p>
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    cx(
                      'mb-0.5 flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition',
                      isActive
                        ? 'bg-brand-50 font-medium text-brand-700 dark:bg-brand-950/60 dark:text-brand-300'
                        : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
                    )
                  }
                >
                  <Icon name={item.icon} />
                  {item.label}
                  {item.needs === 'chat' && Boolean(chat?.unread_total) && (
                    <span className="ml-auto rounded-full bg-red-600 px-1.5 py-0.5 text-xs leading-none font-semibold text-white">
                      {shownCount(chat!.unread_total)}<span className="sr-only"> to read</span>
                    </span>
                  )}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-30 bg-slate-900/40 lg:hidden" onClick={() => setMobileOpen(false)} />
      )}

      {/* ---------------------------------------------------------- main --- */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center gap-3 max-[359px]:flex-wrap border-b border-slate-200 bg-white/90 px-4 py-2.5 backdrop-blur dark:border-neutral-800 dark:bg-neutral-900/90">
          <Button variant="ghost" size="sm" className="lg:hidden" onClick={() => setMobileOpen(true)}
            aria-label="Open navigation" aria-expanded={mobileOpen}>
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2}>
              <path d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </Button>

          {/* The operator inside a reseller's business: say whose, and offer
              the way out. Every list on screen is that reseller's while this
              shows, which is the whole point of showing it. */}
          {reseller.viewing && !inPbx && (
            <div className="flex min-w-0 items-center gap-2">
              <Badge tone="info">
                <StatusDot tone="info" />
                <span className="truncate">Inside {reseller.current?.name ?? 'a reseller'}</span>
              </Badge>
              <Button
                size="sm"
                title="Back to the platform"
                onClick={() => {
                  reseller.leave();
                  navigate('/resellers');
                }}
              >
                Leave
              </Button>
            </div>
          )}

          {/* Inside a customer's phone system: say whose, and offer the way
              out. A console that looks the same from the inside as the
              outside is how a change lands on the wrong company. */}
          {tenant.switchable && inPbx && (
            <div className="flex min-w-0 items-center gap-2">
              <Badge tone="info">
                <StatusDot tone="info" />
                <span className="truncate">Inside {tenant.current?.name ?? 'a customer'}</span>
              </Badge>
              <Button
                size="sm"
                title="Leave this customer and close the tab"
                onClick={() => {
                  // This tab *is* the customer's phone system, opened for it
                  // from the console, so leaving closes it (lib/tenant.tsx,
                  // rule 3) -- and goes back to the tab that opened it, which
                  // is the console. The tab was opened without noopener for
                  // this: the opener is the way back. Focus is handed over
                  // before closing, inside the click, because a browser
                  // allows one window to raise another only on a user's
                  // action, and after close there is nobody left to ask.
                  //
                  // The selection is cleared first, so a tab the browser will
                  // not let a script close is back in the console a moment
                  // later instead of still inside. With no opener at all --
                  // a pasted link, a bookmark, a console tab since closed --
                  // there is nothing to go back to, and this tab becomes the
                  // console rather than closing to nothing.
                  tenant.leave();
                  const back = window.opener && !window.opener.closed ? (window.opener as Window) : null;
                  if (!back) {
                    navigate('/');
                    return;
                  }
                  try {
                    back.focus();
                  } catch {
                    // A browser that refuses to raise it still closes this one.
                  }
                  window.close();
                  window.setTimeout(() => navigate('/'), 250);
                }}
              >
                Leave
              </Button>
            </div>
          )}

          {!tenant.switchable && user.tenant && (
            <div className="flex items-center gap-2 text-sm">
              <span className="font-medium text-slate-800 dark:text-neutral-100">{user.tenant.name}</span>
              {/* On a phone the person's own sign needs the room more than an
                  account that is as it should be. */}
              <span className={cx('inline-flex', presence?.me && user.tenant.status === 'active' && 'max-sm:hidden')}>
                <Badge tone={user.tenant.status === 'active' ? 'good' : 'warning'}>
                  <StatusDot tone={user.tenant.status === 'active' ? 'good' : 'warning'} />
                  {user.tenant.status}
                </Badge>
              </span>
            </div>
          )}

          <div className="ml-auto flex items-center gap-2">
            <MyPresence />
            <Button variant="ghost" size="sm" onClick={() => setDark(!dark)}
              aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}>
              {dark ? '☀' : '☾'}
            </Button>
            <div className="hidden text-right sm:block">
              <p className="text-xs font-medium text-slate-800 dark:text-neutral-100">{user.name}</p>
              <p className="text-[11px] text-slate-500 dark:text-neutral-400">{user.email}</p>
            </div>
            {/* The reseller's own identifier, where somebody on a support call
                can read it out without going looking for it. */}
            {/* Help, with the page somebody was on when they asked. */}
            {user.role === 'customer_admin' && location.pathname !== '/support' && (
              <Link
                to={`/support?from=${encodeURIComponent(location.pathname + location.search)}`}
                className="hidden shrink-0 text-sm text-brand-600 hover:underline sm:inline dark:text-brand-400"
              >
                Get help
              </Link>
            )}
            {user.reseller?.code && (
              <span
                title={user.is_staff ? user.reseller.name : user.brand?.name}
                className="hidden rounded-md border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-600 sm:inline dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
              >
                {user.reseller.code}
              </span>
            )}
            <SignOut />
          </div>
        </header>

        {/* Carrier features this production server is only simulating, E911
            first. Above every page rather than on one of them, because the
            page that would show it is the one nobody has a reason to open.
            Platform staff only: the component asks nothing and draws nothing
            for a reseller or a customer. */}
        <SimulatedBanner />
        {/* Planned work. In the page, not over it, so it hides nothing. On the
            phone it goes underneath: one that appears while somebody is
            dialling must not move the keys under their finger. */}
        {location.pathname !== '/phone' && <MaintenanceBanner from="/maintenance/current" />}

        <main id="main" tabIndex={-1} className="flex-1 px-4 focus:outline-none py-6 sm:px-6 lg:px-8">
          <div className="mx-auto max-w-7xl">
            {onlyPhone && location.pathname !== '/phone' ? <Phone /> : <Outlet />}
          </div>
        </main>
        {location.pathname === '/phone' && <MaintenanceBanner from="/maintenance/current" />}
      </div>
    </div>
    {/* Who is calling, for whoever switched it on. Never beside the dial pad. */}
    <RingNotice hidden={location.pathname === '/phone' || onlyPhone} underCall={location.pathname.startsWith('/chat')} />
    {/* A browser phone call in the corner of every page but its own. */}
    <SoftphoneDock hidden={location.pathname === '/phone' || onlyPhone} above={location.pathname.startsWith('/chat')} />
    </ClickToCallProvider>
  );
}

/**
 * Sign out. For half an hour after a 911 call it asks first, because the browser
 * phone goes with the page and the dispatcher may be about to ring it.
 */
function SignOut() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const phone = useSoftphone();
  const [asking, setAsking] = useState(false);
  // Pressed during a 911 call, and waits for it.
  const [signingOut, setSigningOut] = useState(false);
  const leave = () => {
    setAsking(false);
    if (logout()) navigate('/login');
    else setSigningOut(true);
  };
  const stay = () => setAsking(false);
  // Out of the way of a call that comes in while it is asking.
  if (asking && phone?.onEmergency) setAsking(false);
  return (
    <>
      <Button
        size="sm"
        // The account name beside it can be long, and a flex row shares
        // the shortfall out -- so "Sign out" wrapped to two lines and
        // made the header taller than the content it sits above. It is
        // two words and should stay on one line; the name truncates
        // instead, which is what truncation is for.
        className="shrink-0 whitespace-nowrap"
        disabled={signingOut}
        onClick={() => (phoneBusy('callback') && !phoneBusy('911') ? setAsking(true) : leave())}
      >
        Sign out
      </Button>
      {/* On the page itself: the header is drawn as a sheet of its own, and would hold the dialog in it. */}
      {createPortal(<Modal open={asking} title="911 may still ring you back" onClose={stay}>
        <div className="space-y-4 text-sm text-slate-700 dark:text-neutral-300">
          <p>
            You called 911 from this browser phone less than 30 minutes ago. If you sign out, it disconnects, and the
            dispatcher will not be able to ring this phone back.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="primary" onClick={stay}>Stay</Button>
            <Button onClick={leave}>Sign out anyway</Button>
          </div>
        </div>
      </Modal>, document.body)}
    </>
  );
}

/**
 * Paths that only mean something inside a customer's phone system.
 *
 * Derived from the nav rather than listed again, so a section added there
 * cannot quietly become a page a reseller can land on with no account
 * selected. That state used to be impossible because one was always selected
 * for them; now that nothing is selected until somebody chooses, a direct link
 * to /users as a reseller standing in their own console is a screen with no
 * account to be about -- see App.tsx.
 */
export const PBX_ONLY_PATHS = (() => {
  const inPbx = NAV.filter((s) => s.mode === 'pbx').flatMap((s) => s.items.map((i) => i.to));
  // Minus anything that is also reachable from the console. /plans is in
  // both -- the operator's shelf under Phone system, a reseller's pricing of
  // it under Customers -- and treating it as customer-only would take a
  // reseller's own screen away from them.
  const elsewhere = new Set(
    NAV.filter((s) => s.mode !== 'pbx').flatMap((s) => s.items.map((i) => i.to)),
  );
  return new Set([
    ...inPbx.filter((to) => !elsewhere.has(to)),
    // Porting has no nav entry of its own -- it is reached from Phone numbers,
    // which is where you are when you want a number brought in -- so deriving
    // this set from the nav alone misses it. Both screens are about one
    // account's numbers, and without an account they have nothing to be about.
    '/porting',
    '/porting/status',
  ]);
})();
