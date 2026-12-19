// @ts-check
// The App parent reads its own files and sends changes through the editor routes.
import { createKeyedQueue } from '/peerd-engine/index.js';

export const MAX_APP_DATA_BYTES = 1_000_000;

/** @param {unknown} key */
const dataPath = (key) => typeof key === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(key)
  ? `data/${key}.json`
  : null;

/** @param {unknown} value */
const byteLength = (value) => new TextEncoder().encode(String(value)).byteLength;

/**
 * @param {{
 *   appId:string,
 *   opfs:{read:(path:string)=>Promise<string>,list:()=>Promise<Array<{path:string}>>},
 *   send:(message:Record<string,unknown>)=>Promise<any>,
 * }} deps
 */
export const createAppDataClient = ({ appId, opfs, send }) => {
  // why: A direct read can see an empty file while the editor writes it.
  const queue = createKeyedQueue();
  /** @param {string} op @param {string} path @param {unknown} json */
  const run = async (op, path, json) => {
    try {
      if (op === 'get') {
        let text;
        try { text = await opfs.read(path); }
        catch (error) {
          if ((/** @type {{name?:string}} */ (error))?.name === 'NotFoundError') {
            return { ok: true, value: null };
          }
          throw error;
        }
        if (byteLength(text) > MAX_APP_DATA_BYTES) return { ok: false, error: 'App data value is too large' };
        return { ok: true, value: JSON.parse(text) };
      }
      if (op === 'list') {
        const keys = (await opfs.list())
          .map((file) => file.path.replace(/^\/+/, '').match(/^data\/([a-z0-9][a-z0-9._-]{0,63})\.json$/i)?.[1])
          .filter((/** @type {string|undefined} */ item) => typeof item === 'string')
          .sort();
        return { ok: true, value: keys };
      }
      if (op === 'set') {
        if (typeof json !== 'string' || byteLength(json) > MAX_APP_DATA_BYTES) {
          return { ok: false, error: 'App data value is too large' };
        }
        JSON.parse(json);
        const reply = await send({
          type: 'app/editor-write', appId, path, content: json, runtimeData: true,
        });
        return reply?.ok ? { ok: true, value: true } : { ok: false, error: reply?.error ?? 'App data write failed' };
      }
      if (op === 'delete') {
        // A missing key already meets the delete request.
        const exists = (await opfs.list()).some((file) => file.path.replace(/^\/+/, '') === path);
        if (!exists) return { ok: true, value: true };
        const reply = await send({ type: 'app/editor-delete', appId, path, runtimeData: true });
        return reply?.ok ? { ok: true, value: true } : { ok: false, error: reply?.error ?? 'App data delete failed' };
      }
      return { ok: false, error: 'unsupported App data operation' };
    } catch (error) {
      return { ok: false, error: /** @type {{message?:string}} */ (error)?.message ?? String(error) };
    }
  };
  /** @param {'get'|'set'|'delete'|'list'} op @param {unknown} [key] @param {unknown} [json] */
  const request = async (op, key, json) => {
    const path = op === 'list' ? '' : dataPath(key);
    if (path === null) return { ok: false, error: 'invalid App data key' };
    return queue.enqueue(path, () => run(op, path, json));
  };
  return { request };
};
