// Our single-track MPEG-TS playlists need neither EME nor subtitle/alternate
// audio controllers. hls.js only publishes declarations for the full build.
declare module "hls.js/light" {
  export { default, type FragBufferedData } from "hls.js";
}
