import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './lib/auth';
import { TenantProvider } from './lib/tenant';
import { ResellerProvider } from './lib/reseller';
import { isTransient } from './lib/api';
import { ToastProvider } from './components/ui';
import { ServerGate } from './components/ServerGate';
import { App } from './App';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Asked again only when the failure said nothing about the question --
      // the server or the proxy was not there -- and never for a 4xx, which
      // is an answer. This was `retry: false`: one 502 from a proxy reusing
      // a connection the service had just closed painted a tile as broken for
      // as long as the page stayed open. Two more tries, a second and then
      // two apart, is enough to ride out that and a restart's last moments,
      // and short enough that a real outage still shows within four seconds.
      retry: (count, err) => count < 2 && isTransient(err),
      retryDelay: (n) => Math.min(4_000, 1_000 * 2 ** n),
      refetchOnWindowFocus: false,
      staleTime: 15_000,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Outside every provider on purpose: the session check inside
        AuthProvider is the request that must not be made before the server
        is known to be answering. */}
    <ServerGate>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthProvider>
            {/* Outside the tenant provider: which reseller the operator is
                inside decides which customers the tenant provider lists. */}
            <ResellerProvider>
              <TenantProvider>
                <ToastProvider>
                  <App />
                </ToastProvider>
              </TenantProvider>
            </ResellerProvider>
          </AuthProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </ServerGate>
  </StrictMode>,
);
