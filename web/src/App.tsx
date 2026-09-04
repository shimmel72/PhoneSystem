import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { useTenant } from './lib/tenant';
import { Layout, PBX_ONLY_PATHS } from './components/Layout';
import { LoadingBlock } from './components/ui';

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
import { CallBlocking } from './pages/CallBlocking';
import { Quality } from './pages/Quality';
import { Queues } from './pages/Queues';
import { Resources } from './pages/Resources';
import { LiveCalls } from './pages/LiveCalls';
import { CallHistory } from './pages/CallHistory';
import { Recordings } from './pages/Recordings';
import { Compliance } from './pages/Compliance';
import { Voicemail } from './pages/Voicemail';
import { Plans } from './pages/Plans';
import { Invoices } from './pages/Invoices';
import { Quotes } from './pages/Quotes';
import { Billing } from './pages/Billing';
import { Trunks } from './pages/Trunks';
import { Security } from './pages/Security';
import { RateDecks } from './pages/RateDecks';
import { TaxRates } from './pages/TaxRates';
import { Users } from './pages/Users';
import { Emergency } from './pages/Emergency';
import { Porting } from './pages/Porting';
import { PortStatus } from './pages/PortStatus';
import { Devices } from './pages/Devices';
import { Provisioning } from './pages/Provisioning';
import { AuditLog } from './pages/AuditLog';
import { Settings } from './pages/Settings';

export function App() {
  const { user, loading } = useAuth();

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
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  const isAdmin = user.role === 'super_admin' || user.role === 'reseller_admin';
  const canEdit = user.role !== 'customer_user';

  return (
    <Routes>
      <Route path="/q/:token" element={<PublicQuote />} />
      {/* Kept on the signed-in side too: somebody already holding a session
          may still be following a link for a *different* account, and
          redirecting them home would silently drop it. */}
      <Route path="/set-password" element={<SetPassword />} />
      <Route path="/login" element={<Navigate to="/" replace />} />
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
        <Route path="queues" element={<Queues />} />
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
            Porting is not self-service — a plain user gets neither, and a
            customer administrator watches rather than drives, so /porting
            sends them to the board instead of a form they cannot submit.
            The API enforces this too. */}
        {canEdit && <Route path="porting/status" element={<PortStatus />} />}
        {canEdit && (
          <Route path="porting" element={isAdmin ? <Porting /> : <Navigate to="/porting/status" replace />} />
        )}
        <Route path="devices" element={<Devices />} />
        <Route path="provisioning" element={<Provisioning />} />
        <Route path="audit" element={<AuditLog />} />
        <Route path="settings" element={<Settings />} />

        {/* Customer-only billing self-service */}
        {!isAdmin && <Route path="billing" element={<Billing />} />}

        {/* Admin-only areas: the API enforces this too. */}
        {isAdmin && <Route path="customers" element={<Customers />} />}
        {isAdmin && <Route path="plans" element={<Plans />} />}
        {isAdmin && <Route path="invoices" element={<Invoices />} />}
        {isAdmin && <Route path="quotes" element={<Quotes />} />}
        {isAdmin && <Route path="trunks" element={<Trunks />} />}
        {isAdmin && <Route path="rates" element={<RateDecks />} />}
        {isAdmin && <Route path="tax" element={<TaxRates />} />}
        {user.role === 'super_admin' && <Route path="resellers" element={<Resellers />} />}
        {user.role === 'super_admin' && <Route path="resellers/:id" element={<ResellerHome />} />}
        {user.role === 'super_admin' && <Route path="security" element={<Security />} />}

        <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
    </Routes>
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
  if (user?.is_staff && !entered && PBX_ONLY_PATHS.has(pathname)) {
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
