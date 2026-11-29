/**
 * Portfolio search: turns a customer's words into the CLIP vector beauta-api
 * ranks portfolio photos with. Lives in this process for now (it is already
 * up around the clock) and touches nothing else here; see route.ts for why it
 * can move out unchanged.
 */
export { portfolioSearchRouter } from "./route";
export { warmUpClip } from "./clip";
