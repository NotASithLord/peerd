// @ts-check
// Network-off Discover start screen fixture. Shared across merge-base and HEAD
// visual comparisons so both revisions mount DiscoverSection with enabled=false
// and verify zero outbound messages.
import m from '/vendor/mithril/mithril.js';
import { DiscoverSection } from '/home/discover-section.js';

/** @type {string[]} */ const calls = [];
/** @type {Window & {__exploreFixtureCalls?: string[]}} */ (window).__exploreFixtureCalls = calls;

/** @param {{type:string}} message */
const send = async (message) => {
  calls.push(message.type);
  throw new Error('Network-off Discover fixture has no message authority');
};

m.mount(/** @type {Element} */ (document.getElementById('app')), {
  view: () => m(DiscoverSection, { enabled: false, send }),
});
