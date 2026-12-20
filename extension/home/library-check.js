// @ts-check
// why: Only the user can confirm a restore. Keep the warning in this tab if storage fails.
export const checkPrefix = 'peerd.library.unconfirmed.';
const unchecked = new Set();
/** @param {string} id */
const key = id => checkPrefix + id;
/** @param {string} id */
export const needsCheck = id => {
  try { if (localStorage.getItem(key(id))) return true; } catch { /* Use this tab. */ }
  return unchecked.has(id);
};
/** @param {string} id @param {boolean} required */
export const setCheck = (id, required) => {
  if (!required) unchecked.delete(id);
  try {
    if (required) localStorage.setItem(key(id), '1');
    else localStorage.removeItem(key(id));
  } catch { if (required) unchecked.add(id); }
};
