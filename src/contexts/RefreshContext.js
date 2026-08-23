import { createContext, useContext } from 'react';

// The context object and its accessor hook, deliberately kept apart from the
// provider component. A module that exports both a component and a non-component
// can't be hot-reloaded reliably — React Fast Refresh bails out and does a full
// page reload — so the provider lives in RefreshProvider.jsx and this file holds
// no components at all.
//
// Consumers still import { useRefresh } from '../contexts/RefreshContext', the
// same specifier as before: Vite resolves the extensionless path to .js just as
// it did to .jsx, so the split cost the six consuming components no edits.
export const RefreshContext = createContext(null);

export function useRefresh() {
  const ctx = useContext(RefreshContext);
  if (!ctx) throw new Error('useRefresh must be used inside RefreshProvider');
  return ctx;
}
