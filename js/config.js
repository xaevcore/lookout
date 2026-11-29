/* Lookout — site-wide settings shared by every phone that opens this site.
   meteredApp / meteredKey: free Open Relay TURN (metered.ca). The relay is only used
   when the phones can't reach each other directly (common on mobile data).
   The key is public by design: the worst anyone can do with it is use up the free monthly quota. */
window.LOOKOUT_CONFIG = {
  meteredApp: '',
  meteredKey: ''
};
