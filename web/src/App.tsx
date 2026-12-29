import { useEffect } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { afterSignIn, cameFor } from './lib/after-sign-in';
import { mayOpen } from './lib/may';
import { landingPath, useTenant } from './lib/tenant';
import { Layout, PBX_ONLY_PATHS } from './components/Layout';
import { LoadingBlock } from './components/ui';
import { AcknowledgementGate } from './components/Acknowledgement';
import { SoftphoneDock, SoftphoneProvider } from './components/softphone';
import { useDocumentBrand } from './components/Brand';

import { Login } from './pages/Login';
import { PublicQuote } from './pages/PublicQuote';
import { SetPassword } from './pages/SetPassword';
import { Dashboard } from './pages/Dashboard';
import { StaffHome } from './pages/StaffHome';
import { CustomerHome } from './pages/CustomerHome';
import { Profile } from './pages/Profile';
import { ResellerHome } from './pages/ResellerHome';
import { Resellers } from './pages/Resellers';
import { Staff } from './pages/Staff';
import { Customers } from './pages/Customers';
import { Numbers } from './pages/Numbers';
import { Routing } from './pages/Routing';
import { QueueWallboard } from './pages/QueueWallboard';
import { CallBlocking } from './pages/CallBlocking';
import { Quality } from './pages/Quality';
import { Resources } from './pages/Resources';
import { LiveCalls } from './pages/LiveCalls';
import { CallHistory } from './pages/CallHistory';
import { Recordings } from './pages/Recordings';
import { CarrierCheck } from './pages/CarrierCheck';
import { Filings } from './pages/Filings';
import { Compliance } from './pages/Compliance';
import { Voicemail } from './pages/Voicemail';
import { Plans } from './pages/Plans';
import { Invoices } from './pages/Invoices';
import { Payouts } from './pages/Payouts';
import { Quotes } from './pages/Quotes';
import { Billing } from './pages/Billing';
import { Trunks } from './pages/Trunks';
import { Security } from './pages/Security';
import { RateDecks } from './pages/RateDecks';
import { TaxRates } from './pages/TaxRates';
import { TaxTool } from './pages/TaxTool';
import { Agreements } from './pages/Agreements';
import { Trust } from './pages/Trust';
import { Signup } from './pages/Signup';
import { Support } from './pages/Support';
import { DirectoryPage } from './pages/Directory';
import { ChoosePassword, MyPhone, MySettings } from './pages/MyPhone';
import { ConferencesPage } from './pages/Conferences';
import { StatusPage } from './pages/Status';
import { EmailTemplates } from './pages/EmailTemplates';
import { Users } from './pages/Users';
import { Emergency } from './pages/Emergency';
import { Porting } from './pages/Porting';
import { PortStatus } from './pages/PortStatus';
import { Devices } from './pages/Devices';
import { Provisioning } from './pages/Provisioning';
import { AuditLog } from './pages/AuditLog';
import { Settings } from './pages/Settings';
import { Phone } from './pages/Phone';
import { Texting } from './pages/Texting';
import { Chat } from './pages/Chat';
import { HotDesks } from './pages/HotDesks';
import { OpeningHours } from './pages/OpeningHours';

/** To the sign-in form, remembering the recording a link was about. */
function ToSignIn() {
  const { pathname, search } = useLocation();
  cameFor(pathname + search);
  return <Navigate to="/login" replace />;
}

export function App() {
  const { user, loading, isPlatform } = useAuth();
  const { pathname } = useLocation();
  // The tab's title and icon follow the brand the operator chose, if any.
  useDocumentBrand(user?.brand);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LoadingBlock label="Starting portal" />
      </div>
    );
  }

  if (!user) {
    return (
      <Routes>
        {/* A prospect has no account and must not be bounced to a sign-in
            page for a link that was sent to them. */}
        <Route path="/q/:token" element={<PublicQuote />} />
        {/* Somebody following a welcome link has no password yet, which is
            the entire point -- bouncing them to a sign-in form would be
            bouncing them to the thing the link exists to avoid. */}
        <Route path="/set-password" element={<SetPassword />} />
        <Route path="/login" element={<Login />} />
        {/* Open only when the operator has opened sign-up; the page says so otherwise. */}
        <Route path="/signup" element={<Signup />} />
        <Route path="/status" element={<StatusPage />} />
        <Route path="*" element={<ToSignIn />} />
      </Routes>
    );
  }

  // Somebody who only has a phone: a web page of their own, and no other route
  // even by typing it. The server refuses the rest whatever is asked for here.
  if (user.role === 'customer_user') {
    // Their browser phone is around all of it, for the reasons given below.
    return (
      <SoftphoneProvider key={`${user.is_staff ? 's' : 'u'}${user.id}`}>
      {/* Not over a link from an email: it is how somebody chooses a password
          who does not know the one they were given. */}
      {user.password_due && pathname !== '/set-password' ? <><ChoosePassword /><SoftphoneDock /></> : (
      <Routes>
        <Route path="/login" element={<Navigate to={afterSignIn()} replace />} />
        <Route element={<><Outlet /><SoftphoneDock /></>}>
          <Route path="/q/:token" element={<PublicQuote />} />
          <Route path="/set-password" element={<SetPassword />} />
          <Route path="/status" element={<StatusPage />} />
        </Route>
        <Route element={<AcknowledgementGate />}>
          <Route element={<Layout />}>
            <Route index element={<MyPhone />} />
            <Route path="phone" element={<Phone />} />
            <Route path="voicemail" element={<Voicemail />} />
            <Route path="calls" element={<CallHistory />} />
            <Route path="recordings" element={<Recordings />} />
            <Route path="texting" element={<Texting />} />
            <Route path="chat" element={<Chat />} />
            <Route path="chat/:conversationId" element={<Chat />} />
            <Route path="directory" element={<DirectoryPage />} />
            <Route path="settings" element={<MySettings />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Route>
      </Routes>
      )}
      </SoftphoneProvider>
    );
  }

  const isAdmin = isPlatform || user.role === 'reseller_admin';

  return (
    // Around every route, because the browser's Back button can lead to any of
    // them during a call. Another person's phone is another one.
    <SoftphoneProvider key={`${user.is_staff ? 's' : 'u'}${user.id}`}>
    <Routes>
      <Route path="/login" element={<Navigate to={afterSignIn()} replace />} />
      {/* Without the shell, and still with the call that is up. */}
      <Route element={<><Outlet /><SoftphoneDock /></>}>
        <Route path="/q/:token" element={<PublicQuote />} />
        {/* Kept on the signed-in side too: somebody already holding a session
            may still be following a link for a *different* account, and
            redirecting them home would silently drop it. */}
        <Route path="/set-password" element={<SetPassword />} />
        <Route path="/status" element={<StatusPage />} />
      </Route>
      {/* Where a new tab lands to become one customer's phone system. Outside
          the shell: the shell decides its nav by whether an account is
          entered, and this is the moment that changes. */}
      <Route path="/open/:id" element={<OpenAccount />} />
      {/* The 911 notice, and the service terms once published, before the
          portal itself -- for the people on a customer account only, and in
          the web portal only. See components/Acknowledgement.tsx. */}
      <Route element={<AcknowledgementGate />}>
      <Route element={<Layout />}>
        <Route element={<NeedsAnAccount />}>
        <Route index element={<Home />} />
        {/* The charts, which used to be what the root path showed. Still
            here, still useful, and now on a route of its own so that home
            can be the thing somebody signing in actually wants — see
            pages/CustomerHome.tsx. Anyone who had bookmarked the dashboard
            was bookmarking "/", which still resolves. */}
        <Route path="dashboard" element={<Dashboard />} />
        {/* Extensions folded into Users: one screen makes a person, their
            line and their number. Kept as a redirect so bookmarks and any
            link still land somewhere useful rather than on a blank page. */}
        <Route path="extensions" element={<Navigate to="/users" replace />} />
        <Route path="numbers" element={<Numbers />} />
        <Route path="routing" element={<Routing />} />
        <Route path="call-blocking" element={<CallBlocking />} />
        <Route path="quality" element={<Quality />} />
        {/* Call queues are a tab of Call routing now. Kept as a redirect so
            bookmarks and old links land on the tab rather than a blank page. */}
        <Route path="queues" element={<Navigate to="/routing?tab=queues" replace />} />
        {/* One queue, live, for a screen on the wall. */}
        <Route path="queues/:id/wallboard" element={<QueueWallboard />} />
        <Route path="resources" element={<Resources />} />
        <Route path="live" element={<LiveCalls />} />
        <Route path="calls" element={<CallHistory />} />
        <Route path="recordings" element={<Recordings />} />
        <Route path="compliance" element={<Compliance />} />
        <Route path="voicemail" element={<Voicemail />} />
        <Route path="users" element={<Users />} />
        {/* Staff logins are the operator's own people, not a company's, so
            this is reachable from the staff console rather than from inside a
            customer -- see the nav. */}
        {isAdmin && <Route path="staff" element={<Staff />} />}
        <Route path="users/:id" element={<Profile />} />
        <Route path="emergency" element={<Emergency />} />
        {/* Both reached from Phone numbers, each in its own tab: /porting to
            raise and manage an order, /porting/status to watch one.
            Porting is not self-service: a customer administrator watches
            rather than drives, so /porting sends them to the board instead
            of a form they cannot submit. The API enforces this too. */}
        <Route path="porting/status" element={<PortStatus />} />
        <Route path="porting" element={isAdmin ? <Porting /> : <Navigate to="/porting/status" replace />} />
        <Route path="devices" element={<Devices />} />
        {/* The browser phone; the page itself says when it is not switched on. */}
        <Route path="phone" element={<Phone />} />
        <Route path="texting" element={<Texting />} />
        <Route path="chat" element={<Chat />} />
        <Route path="chat/:conversationId" element={<Chat />} />
        <Route path="hot-desks" element={<HotDesks />} />
        <Route path="opening-hours" element={<OpeningHours />} />
        <Route path="provisioning" element={<Provisioning />} />
        <Route path="audit" element={<AuditLog />} />
        <Route path="settings" element={<Settings />} />
        {/* Customers write in here; staff answer from the same page. */}
        <Route path="support" element={<Support />} />
        <Route path="directory" element={<DirectoryPage />} />
        <Route path="conferences" element={<ConferencesPage />} />

        {/* Customer-only billing self-service */}
        {!isAdmin && <Route path="billing" element={<Billing />} />}

        {/* Admin-only areas: the API enforces this too. */}
        {isAdmin && <Route path="customers" element={<Customers />} />}
        {isAdmin && <Route path="plans" element={<Plans />} />}
        {isAdmin && <Route path="invoices" element={<Invoices />} />}
        {isAdmin && <Route path="payouts" element={<Payouts />} />}
        {isAdmin && <Route path="quotes" element={<Quotes />} />}
        {isAdmin && <Route path="trunks" element={<Trunks />} />}
        {isAdmin && <Route path="rates" element={<RateDecks />} />}
        {isPlatform && <Route path="carrier-check" element={<CarrierCheck />} />}
        {isPlatform && <Route path="filings" element={<Filings />} />}
        {isAdmin && <Route path="tax" element={<TaxRates />} />}
        {/* Every reseller's earnings and every customer's bill side by side:
            the platform operator's alone. Opened in its own tab from Invoices. */}
        {isPlatform && <Route path="tax-tool" element={<TaxTool />} />}
        {isPlatform && <Route path="resellers" element={<Resellers />} />}
        {isPlatform && <Route path="resellers/:id" element={<ResellerHome />} />}
        {isPlatform && <Route path="security" element={<Security />} />}
        {/* The contracts the platform is sold on. The operator's alone: a
            reseller reading the other reseller agreement learns the
            operator's terms of trade. */}
        {isPlatform && <Route path="agreements" element={<Agreements />} />}
        {isPlatform && <Route path="trust" element={<Trust />} />}
        {/* Every email the portal sends, rendered with sample data. */}
        {isPlatform && <Route path="email-templates" element={<EmailTemplates />} />}

        <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
      </Route>
    </Routes>
    </SoftphoneProvider>
  );
}

/**
 * A tab becoming a customer's phone system.
 *
 * Reached at /open/:id, in the tab the console opened for it (see rule 3 in
 * lib/tenant.tsx). It enters the account in this tab -- this tab's storage,
 * this tab's header -- and goes where the link said, or home. An account not
 * in this login's book is refused here rather than half-entered: `entered`
 * would never become true for it, and a redirect on that would put somebody
 * on a page about nobody.
 *
 * A customer login has exactly one account and is always inside it, so for
 * them this is only a redirect.
 */
function OpenAccount() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const { user } = useAuth();
  const { tenants, loading, entered, tenantId, enter } = useTenant();
  const wanted = Number(id);
  const to = landingPath(params.get('to'));
  const known = Number.isInteger(wanted) && tenants.some((t) => t.id === wanted);

  useEffect(() => {
    if (user?.is_staff && !loading && known && tenantId !== wanted) enter(wanted);
    // `enter` is remade on every render; the guard on tenantId is what stops
    // this running twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.is_staff, loading, known, wanted, tenantId]);

  if (!user?.is_staff) return <Navigate to={to} replace />;
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LoadingBlock label="Opening" />
      </div>
    );
  }
  if (!known) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="max-w-md text-center">
          <p className="text-base font-semibold text-slate-900 dark:text-neutral-100">That customer is not in your book</p>
          <p className="mt-2 text-sm text-slate-600 dark:text-neutral-400">
            The link named an account this login cannot see. It may have been closed, or it may belong
            to another reseller.
          </p>
          <Link to="/" className="mt-4 inline-block text-sm text-brand-600 hover:underline dark:text-brand-300">
            Back to your console
          </Link>
        </div>
      </div>
    );
  }
  if (entered && tenantId === wanted) return <Navigate to={to} replace />;
  return (
    <div className="flex min-h-screen items-center justify-center">
      <LoadingBlock label="Opening" />
    </div>
  );
}

/**
 * A phone system's pages need a phone system to be about.
 *
 * Staff used to be dropped into one of their customers on sign-in, so this
 * could not arise: something was always selected. Nothing is now -- an account
 * is opened because somebody opened it -- and that leaves one new state worth
 * handling rather than discovering: a reseller standing in their own console
 * following a bookmark to /users.
 *
 * Sent home rather than shown an empty page, because home is where the
 * accounts are and picking one is what they need to do. The nav does not offer
 * these links from the console at all; this is for the link that came from
 * somewhere else.
 */
function NeedsAnAccount() {
  const { entered, loading } = useTenant();
  const { user } = useAuth();
  const { pathname } = useLocation();

  // Never while the answer is still arriving: redirecting on a "no" that is
  // really a "not yet" throws somebody out of the page they asked for.
  if (loading) return <LoadingBlock label="Loading" />;
  // Or a page with nothing on it for Support, Billing or Read-only.
  if ((user?.is_staff && !entered && PBX_ONLY_PATHS.has(pathname)) || !mayOpen(pathname)) {
    return <Navigate to="/" replace />;
  }
  return <Outlet />;
}

/**
 * What the root path shows, which depends on where you are.
 *
 * Tiles either way now. Staff standing in their own console get the short list
 * of things a reseller does; inside a customer's phone system -- and for a
 * customer, who is only ever inside their own -- it is the list of things you
 * do to a phone system. One route, because "home" is one idea; two answers,
 * because they are two places.
 *
 * It used to be tiles for staff and the *dashboard* for everybody else, and
 * that was the wrong split. The dashboard answers "how is it going", which is
 * a fine question and not the one anybody has at the moment they sign in --
 * nobody opens their phone system to look at a chart. They came to add a
 * person, point a number somewhere else, or find out who rang. The charts are
 * one click away on /dashboard, and are the first tile.
 */
function Home() {
  const { entered, loading } = useTenant();
  const { user } = useAuth();
  // Decided only once the list of accounts has arrived. Answering "where am
  // I" before then answers it wrongly and then flips, which is how somebody
  // sees a customer's page for a moment on the way to their own console --
  // and, on a browser holding a stale selection, whose page it was.
  if (user?.is_staff && loading) return <LoadingBlock label="Loading your console" />;
  return user?.is_staff && !entered ? <StaffHome /> : <CustomerHome />;
}
