// @ts-check
// background/routes/contacts.js — known-peer overlay routes.
//
// A contact is a user-owned overlay (name/notes/tags) on a peer's did:key.
// contacts/list returns the union of saved overlays + peers we've installed
// apps from + peers in the audit timeline, folded with a derived activity
// summary (mergeContacts) — no network, correct on every channel. No reassigned
// module state. Bodies verbatim, deps injected, imports none.

/**
 * @param {Record<string, any>} deps
 * @returns {Record<string, (msg?: any) => Promise<any>>}
 */
export const makeContactsRoutes = (deps) => {
  const { vault, auditLog, contacts, appRegistry, mergeContacts } = deps;

  return {
    // --- contacts (known peers) -------------------------------------------
    // While locked, return only the public fields Home needs (did, display
    // name, and installed apps from this maker); personal notes, tags,
    // favorites, timestamps, and audit history stay gated behind unlock.
    'contacts/list': async () => {
      const publicRows = (/** @type {any} */ saved, /** @type {any} */ installedApps) => {
        const publicSaved = (Array.isArray(saved) ? saved : []).map((/** @type {any} */ c) => ({
          did: c?.did,
          name: c?.name ?? null,
        }));
        return mergeContacts({ saved: publicSaved, installedApps, auditEntries: [] }).map((/** @type {any} */ row) => ({
          did: row.did,
          name: row.name ?? null,
          notes: '',
          tags: [],
          favorite: false,
          saved: false,
          createdAt: null,
          updatedAt: null,
          activity: {
            appsInstalled: row.activity?.appsInstalled ?? [],
            appCount: row.activity?.appCount ?? 0,
            installCount: 0,
            updateCount: 0,
            eventCount: 0,
            firstEventAt: null,
            lastEventAt: null,
          },
        }));
      };
      try {
        if (vault.isLocked()) {
          const [saved, installedApps] = await Promise.all([
            contacts.list(),
            appRegistry.list(),
          ]);
          return { ok: true, contacts: publicRows(saved, installedApps) };
        }
        const [saved, installedApps, auditEntries] = await Promise.all([
          contacts.list(),
          appRegistry.list(),
          auditLog.list(),
        ]);
        if (vault.isLocked()) {
          return { ok: true, contacts: publicRows(saved, installedApps) };
        }
        return { ok: true, contacts: mergeContacts({ saved, installedApps, auditEntries }) };
      } catch (e) {
        return { ok: false, error: /** @type {{ message?: string }} */ (e)?.message ?? String(e) };
      }
    },
  };
};
