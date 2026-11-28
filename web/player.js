// Browser side of the UI client stream (served by `uiclient.py stream serve`).
//
// Layers: <video> = the game's world layer (WebRTC), <canvas> = the UI client (Unity WebGL build), on top and
// transparent. Every video frame carries a tag band below the world image with the game's frame number
// (see WorldStream.cs); the UI state for that frame is pushed to the client just before the frame is shown.
//
// ?remote=1: remote play for agents and tests (`uiclient.py stream play/do/view`): the page posts what it shows
// (world video + UI) every second and plays input steps queued on the server through the input channel.
// Modes: live (default) = video + UI from the game; ?mode=replay = UI only, from a recorded session
// (`stream serve --replay <session folder>`); ?ui=0 = video only; ?bench=<seconds> = measure, then POST the
// results to /api/report (`uiclient.py stream bench` runs this in a headless browser).
"use strict";

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const stats = { tagOk: 0, tagBad: 0, lastFrame: -1, frameGaps: 0, videoFrames: 0, pushed: 0, applied: 0, events: 0 };
let info = null, unity = null, W = 1280, H = 720, BAND = 16;

// Called once per presented video frame: requestVideoFrameCallback where it works, otherwise once per animation
// frame with duplicates (same tag as last time) skipped. Some embedded browsers never fire the video callback.
const frameListeners = [];
function onVideoFrame(fn) { frameListeners.push(fn); }
// While the listeners run: the picture of the frame they are told about (the <video> element, or the VideoFrame its
// tag was read from); listeners that copy the frame draw this, never the <video> element directly.
let frameSrc = null;
let asyncTag = typeof VideoFrame === "function" && params.get("tagread") !== "sync";
// Frame source of the split client (?framesrc=video: the old path). "track": the decoded frames straight from the
// WebRTC track (MediaStreamTrackProcessor), tag read and drawn from the same frame. The old path wrapped the <video>
// element's current picture in a VideoFrame on every video frame callback, and on the Linux/NVIDIA viewer that
// constructor waits on the main thread for all queued GPU work, the client's WebGL frame included (11-14 ms of the
// 16.7 ms frame, which tipped the client's frame loop into 30 Hz). Pixel streaming (no client) keeps the
// <video> path: what it shows is the <video> element itself.
let videoTrack = null, trackFrames = null;
const trackSource = () => videoInClient && params.get("framesrc") !== "video" && typeof MediaStreamTrackProcessor === "function";
const srcW = (s) => s.videoWidth || s.displayWidth || 0, srcH = (s) => s.videoHeight || s.displayHeight || 0;

function log(msg) {
  const el = $("log");
  el.textContent += new Date().toISOString().substr(11, 12) + "  " + msg + "\n";
  el.scrollTop = el.scrollHeight;
}

// errors of the client (Unity prints exceptions through console.error) also go to the page log and reports
const recentErrors = [];
{ // Unity also reports shader and rendering problems through console.log ("ERROR: Shader ...")
  const orig = console.log.bind(console);
  console.log = (...a) => {
    orig(...a);
    try {
      const msg = a.map(String).join(" ");
      if (/shader|ERROR|not supported/i.test(msg)) {
        log("console: " + msg.slice(0, 600));
        recentErrors.push(msg.slice(0, 400)); if (recentErrors.length > 8) recentErrors.shift();
      }
    } catch (_) { /* ignore */ }
  };
}
for (const level of ["error", "warn"]) {
  const orig = console[level].bind(console);
  console[level] = (...a) => {
    orig(...a);
    try {
      const msg = a.map(String).join(" ");
      log(level + ": " + msg.slice(0, 600));
      if (level === "error") { recentErrors.push(msg.slice(0, 400)); if (recentErrors.length > 4) recentErrors.shift(); }
    } catch (_) { /* ignore */ }
  };
}
window.addEventListener("error", (e) => log("page error: " + e.message));

// ------------------------------------------------------------------------------------------ layout
function layout() {
  const fit = $("fit"), stage = $("stage");
  // the picture fits the window; desktop pages keep room for the panel below, touch devices and full screen use it all
  const full = document.fullscreenElement === fit;
  const room = full ? window.innerHeight : matchMedia("(pointer: coarse)").matches ? window.innerHeight - fit.getBoundingClientRect().top - 8
                                                                                 : window.innerHeight - 190;
  const scale = params.get("fit") === "0" ? 1 : Math.min(fit.clientWidth / W, Math.max(room, 120) / H);
  stage.style.width = W + "px"; stage.style.height = H + "px";
  stage.style.transform = "scale(" + scale + ")";
  stage.style.left = full ? Math.max(0, (fit.clientWidth - W * scale) / 2) + "px" : "0px";
  stage.style.top = full ? Math.max(0, (window.innerHeight - H * scale) / 2) + "px" : "0px";
  fit.style.height = full ? "100%" : H * scale + "px";
  const v = $("video");
  // the video may be smaller than the game (stream size cap): its image is stretched over W x H and the tag band,
  // scaled alike, falls outside the stage and is clipped
  const band = v.videoHeight > BAND ? H * BAND / (v.videoHeight - BAND) : BAND;
  v.width = W; v.height = Math.round(H + band);
  v.style.width = W + "px"; v.style.height = (H + band) + "px";
  v.style.objectFit = "fill";
  // Unity sizes its drawing buffer as (on-screen canvas size x devicePixelRatio); the stage is scaled to fit the
  // window, so the ratio compensates to keep the buffer at exactly the game's resolution (slightly above, so that
  // rounding or truncation both land on W x H)
  const c = $("unity");
  c.style.width = W + "px"; c.style.height = H + "px";
  const shown = c.getBoundingClientRect().width;
  unityPixelRatio = shown > 0 ? (W + 0.25) / shown : 1;
  if (unity && unity.Module) unity.Module.devicePixelRatio = unityPixelRatio;
}
let unityPixelRatio = 1;
window.addEventListener("resize", layout);
document.addEventListener("DOMContentLoaded", () => $("video").addEventListener("resize", layout));   // video size known or changed

// ------------------------------------------------------------------------------------------ UI client
// ------------------------------------------------------------------------------------------ page info
// Served by the stream server: /api/info. Hosted as static files (e.g. GitHub Pages, see `stream publish`):
// games/<game>/manifest.json, chosen with ?game=; signaling then always goes through the relay.
async function loadInfo() {
  if (!params.get("game") || params.get("api") === "1") {
    try {
      const r = await fetch("/api/info" + (params.get("build") ? "?build=" + encodeURIComponent(params.get("build")) : ""));
      if (r.ok) return await r.json();
    } catch (_) { /* no stream server: static hosting */ }
  }
  const game = params.get("game");
  if (!game) throw new Error("no stream server here: open the link with ?game=<game>&code=...&key=...");
  const base = "games/" + encodeURIComponent(game) + "/";
  const m = await (await fetch(base + "manifest.json", { cache: "no-cache" })).json();
  m.static = true;
  m.base = base;
  return m;
}

// A client file stored in parts (static hosts limit file sizes): the parts are streamed in order, through the
// gzip unpacker when packed, into one blob for the Unity loader. Only one part is held at a time (a failed part
// is fetched again before any of it is passed on), so the page never keeps several copies of the client in
// memory: phones (iPhone Safari above all) close tabs that use too much. Progress covers all parts of all files.
const partProgress = { total: 0, done: 0 };
// the published client's version (stream publish): cached files of an older version are never used
const versioned = (url) => info && info.version && !url.startsWith("blob:") ? url + (url.includes("?") ? "&" : "?") + "v=" + info.version : url;
async function fetchPart(url) {
  // a dropped connection (mobile data, flaky networks) retries the part, up to 5 times
  for (let attempt = 1; ; attempt++) {
    const got = [];
    let n = 0;
    try {
      const r = await fetch(versioned(url), { cache: attempt > 1 ? "reload" : "default" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got.push(value);
        n += value.length;
        setStatus("Downloading the game client: " + Math.round(100 * (partProgress.done + n) / Math.max(1, partProgress.total)) + "%");
      }
      partProgress.done += n;
      return got;
    } catch (e) {
      report("download-retry", { part: url.split("/").pop(), attempt, error: String(e && e.message || e).slice(0, 200) });
      if (attempt >= 5) throw new Error(url.split("/").pop() + ": " + (e && e.message || e));
      setStatus("Download interrupted; retrying (" + attempt + ")...");
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}
async function joinedUrl(entry, type) {
  if (typeof entry === "string") return entry;
  const t0 = performance.now();
  let i = 0;
  const source = new ReadableStream({
    async pull(ctrl) {
      if (i >= entry.parts.length) { ctrl.close(); return; }
      for (const chunk of await fetchPart(info.base + entry.parts[i++])) ctrl.enqueue(chunk);
    },
  });
  const stream = entry.gzip ? source.pipeThrough(new DecompressionStream("gzip")) : source;
  const blob = await new Response(stream, { headers: { "Content-Type": type } }).blob();
  report("download-done", { file: entry.parts[0].split("/").pop().replace(/\.part\d+$/, ""), mb: Math.round(entry.size / 1048576),
                            unpackedMB: Math.round(blob.size / 1048576), ms: Math.round(performance.now() - t0) });
  return URL.createObjectURL(blob);
}

// ------------------------------------------------------------------------------------------ view toggle
// What the viewer sees; the game, the stream and lockstep are unchanged in every view.
//   full:  the world video from the game machine with the UI drawn by the local client on top
//   world: the world video alone (the client's canvas is hidden)
//   ui:    the local client alone; it draws the world video itself, so it is handed a black frame of the same size
let view = params.get("view") || "full";
const VIEW_NOTES = {
  full: "World rendered and encoded on the game machine, streamed as video; UI rebuilt and drawn by the client in this browser.",
  world: "Only the streamed video: the game's world without any UI (the UI is never in the video).",
  ui: "Only the client in this browser: the game's UI rebuilt from the state stream, over black.",
};
let blackFrame = null;
function videoForClient() {
  const v = $("video");
  if (view !== "ui" && exactPairing) return (heldVF && !canvasOverride ? heldProxy : heldFrame) || blackFor(v);   // the frame that goes with the applied UI
  if (view !== "ui" || !v.videoWidth) return v;
  if (!blackFrame || blackFrame.width !== v.videoWidth || blackFrame.height !== v.videoHeight) {
    blackFrame = document.createElement("canvas");
    blackFrame.width = v.videoWidth; blackFrame.height = v.videoHeight;
    const x = blackFrame.getContext("2d"); x.fillStyle = "#000"; x.fillRect(0, 0, blackFrame.width, blackFrame.height);
    // the client's upload reads these like a <video> element's
    Object.defineProperties(blackFrame, { videoWidth: { get: () => blackFrame.width }, videoHeight: { get: () => blackFrame.height }, readyState: { value: 4 } });
  }
  return blackFrame;
}
function applyView() {
  const v = $("video"), c = $("unity");
  for (const b of document.querySelectorAll("#view button[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  $("view-note").textContent = VIEW_NOTES[view] || "";
  c.style.visibility = view === "world" ? "hidden" : "visible";
  // with the client compositing, the <video> is only visible in the world view; with page compositing it is the
  // world layer under the transparent client canvas, hidden in the UI view
  v.style.opacity = videoInClient ? (view === "world" ? "1" : "0") : (view === "ui" ? "0" : "1");
}
document.addEventListener("DOMContentLoaded", () => {
  for (const b of document.querySelectorAll("#view button[data-view]"))
    b.addEventListener("click", () => { view = b.dataset.view; applyView(); $("input").focus(); });
  applyView();
  // full screen (phones: also landscape where the browser allows locking it)
  $("fs").addEventListener("click", async () => {
    const fit = $("fit");
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        await (fit.requestFullscreen || fit.webkitRequestFullscreen).call(fit);
        try { await screen.orientation.lock("landscape"); } catch (_) { /* not supported (desktop, iOS) */ }
      }
    } catch (e) { log("full screen: " + e.message); }
  });
  document.addEventListener("fullscreenchange", () => setTimeout(layout, 50));
});

// Called by the client's UiOnlyWebVideoUpload (jslib) through window.uiOnlyWeb.upload: copy a picture (canvas / video / VideoFrame) into a WebGL texture the way
// the client's UiOnlyWebVideoUpload did (rows flipped, sRGB bytes stored as they are), fast.
// Chrome has no GPU path for uploading a DOM picture into an SRGB8_ALPHA8 texture (Unity's texture in Linear-color
// projects): it copies through the CPU and blocks the page (31 ms per 1080p frame on the Linux viewer's GTX 1080,
// against 1.4 ms into RGBA8). Here the picture goes into a private RGBA8 texture (fast path) and is drawn into the
// sRGB texture by a shader that decodes sRGB to linear; the texture's sRGB encoding on write restores the same bytes.
// YUV -> RGB for a VideoFrame's colorSpace (matrix and range): RGB = m * (YUV - off), all in 0..1, m column-major.
// ?yuvmatrix=bt709|smpte170m|bt2020-ncl and ?yuvrange=full|limited override what the frame says.
function yuvMatrix(cs) {
  const key = (params.get("yuvmatrix") || (cs && cs.matrix) || "bt709") + "/" + (params.get("yuvrange") || (cs && cs.fullRange ? "full" : "limited"));
  if (yuvMatrix.c[key]) return yuvMatrix.c[key];
  const K = { bt709: [0.2126, 0.0722], smpte170m: [0.299, 0.114], bt470bg: [0.299, 0.114], "bt2020-ncl": [0.2627, 0.0593] }[key.split("/")[0]] || [0.2126, 0.0722];
  const [kr, kb] = K, kg = 1 - kr - kb, full = key.endsWith("/full");
  const ys = full ? 1 : 255 / 219, cs2 = full ? 1 : 255 / 224;
  const m = new Float32Array([ys, ys, ys,                                              // column: Y
                              0, -cs2 * 2 * kb * (1 - kb) / kg, cs2 * 2 * (1 - kb),   // column: U (Cb)
                              cs2 * 2 * (1 - kr), -cs2 * 2 * kr * (1 - kr) / kg, 0]);  // column: V (Cr)
  const off = new Float32Array([full ? 0 : 16 / 255, 128 / 255, 128 / 255]);
  if (!yuvMatrix.logged) { yuvMatrix.logged = true; log("yuv upload: matrix " + key + (cs ? " (frame says " + cs.matrix + ", fullRange " + cs.fullRange + ")" : "")); }
  return (yuvMatrix.c[key] = { m, off });
}
yuvMatrix.c = {};

// The viewport and color mask, kept on the page side: Chrome answers getParameter(VIEWPORT / COLOR_WRITEMASK) with
// a synchronous round trip to the GPU process, which first finishes everything queued, the UI client's whole WebGL
// frame included (~9 ms per upload on the Linux/NVIDIA viewer: the UISplit frame-rate gap). The context's viewport()
// and colorMask() are wrapped once (Unity's calls go through them too) and the values read once at the start.
// ?shadowgl=0: query as before.
const shadows = new WeakMap();
function shadowOf(gl) {
  let sh = shadows.get(gl);
  if (sh) return sh;
  if (params.get("shadowgl") === "0") return { get vp() { return gl.getParameter(gl.VIEWPORT); }, get mask() { return gl.getParameter(gl.COLOR_WRITEMASK); }, ps: (k) => gl.getParameter(k) };
  // pixel-store values (UNPACK_ROW_LENGTH and the like are also answered by a round trip), by enum
  const PSK = [gl.UNPACK_ALIGNMENT, gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_IMAGES,
               gl.UNPACK_FLIP_Y_WEBGL, gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.PACK_ALIGNMENT, gl.PACK_ROW_LENGTH, gl.PACK_SKIP_ROWS, gl.PACK_SKIP_PIXELS];
  const psv = new Map(PSK.map((k) => [k, gl.getParameter(k)]));
  sh = { vp: Array.from(gl.getParameter(gl.VIEWPORT)), mask: Array.from(gl.getParameter(gl.COLOR_WRITEMASK)), ps: (k) => (psv.has(k) ? psv.get(k) : gl.getParameter(k)) };
  const vp = gl.viewport, cm = gl.colorMask, pst = gl.pixelStorei;
  gl.viewport = function (x, y, w, h) { sh.vp = [x | 0, y | 0, w | 0, h | 0]; return vp.call(this, x, y, w, h); };
  gl.colorMask = function (r, g, b, a) { sh.mask = [!!r, !!g, !!b, !!a]; return cm.call(this, r, g, b, a); };
  gl.pixelStorei = function (k, v) {
    const r = pst.call(this, k, v);
    if (psv.has(k)) psv.set(k, typeof psv.get(k) === "boolean" ? !!v : v);
    return r;
  };
  shadows.set(gl, sh);
  return sh;
}
// ?prof=1: where an upload's time goes (ms, summed): state queries, picture upload, draw, state restore
const upT = { query: 0, tex: 0, draw: 0, restore: 0 };
const upQ = {}, qProf = params.get("qprof") === "1";
function makeVideoUploader() {
  const encOf = new WeakMap();   // Unity texture -> its color encoding (gl.SRGB or gl.LINEAR)
  let res = null;
  const VS = "#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.0-1.0,0.0,1.0);}";
  // dec=1: the target is an sRGB texture (decode, the GPU encodes on write); dec=0: a linear target, copy as is
  const FS = "#version 300 es\nprecision highp float;uniform highp sampler2D s;uniform int h;uniform int dec;out vec4 o;" +
    "void main(){ivec2 p=ivec2(gl_FragCoord.xy);vec4 c=texelFetch(s,ivec2(p.x,h-1-p.y),0);if(dec==0){o=c;return;}" +
    "vec3 lo=c.rgb/12.92,hi=pow((c.rgb+0.055)/1.055,vec3(2.4));o=vec4(mix(hi,lo,vec3(lessThanEqual(c.rgb,vec3(0.04045)))),c.a);}";
  // ?yuvupload=1 (track source): the decoded frame's own Y, U, V planes (I420; NV12: Y and interleaved UV), copied
  // out once per decoded frame, go into small one-channel textures and are turned into RGB here. Chrome hands the
  // track's frames over in CPU memory, and texImage2D(VideoFrame) converts them to RGBA on the main thread (about
  // 12 ms per 1080p frame on the Linux/NVIDIA viewer, which held UISplit at ~35 shown fps); three plane uploads take
  // about 1 ms. m/off: the frame's YUV->RGB matrix and offsets (its colorSpace, limited or full range); chroma is
  // sampled bilinearly at the luma pixel's centre.
  const FSY = "#version 300 es\nprecision highp float;uniform highp sampler2D sy;uniform highp sampler2D su;uniform highp sampler2D sv;" +
    "uniform int h;uniform int dec;uniform int nv;uniform vec2 lsz;uniform mat3 m;uniform vec3 off;out vec4 o;" +
    "void main(){ivec2 p=ivec2(gl_FragCoord.xy);ivec2 q=ivec2(p.x,h-1-p.y);vec2 uv=(vec2(q)+0.5)/lsz;" +
    "float Y=texelFetch(sy,q,0).r;vec2 C=nv==1?texture(su,uv).rg:vec2(texture(su,uv).r,texture(sv,uv).r);" +
    "vec3 c=clamp(m*(vec3(Y,C)-off),0.0,1.0);if(dec==0){o=vec4(c,1.0);return;}" +
    "vec3 lo=c/12.92,hi=pow((c+0.055)/1.055,vec3(2.4));o=vec4(mix(hi,lo,vec3(lessThanEqual(c,vec3(0.04045)))),1.0);}";
  function init(gl) {
    const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const py = gl.createProgram();
    gl.attachShader(py, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(py, sh(gl.FRAGMENT_SHADER, FSY)); gl.linkProgram(py);
    if (!gl.getProgramParameter(py, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(py));
    const U = (n) => gl.getUniformLocation(py, n);
    return { gl, p, uS: gl.getUniformLocation(p, "s"), uH: gl.getUniformLocation(p, "h"), uDec: gl.getUniformLocation(p, "dec"), vao: gl.createVertexArray(),
             fb: gl.createFramebuffer(), stage: null, w: 0, h: 0,
             py, y: { sy: U("sy"), su: U("su"), sv: U("sv"), h: U("h"), dec: U("dec"), nv: U("nv"), lsz: U("lsz"), m: U("m"), off: U("off") }, planes: null };
  }
  function planeTex(gl) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  // the YUV planes into three textures (units 0-2); pixel-store state is set here and put back by the caller
  function uploadPlanes(gl, pl) {
    if (!res.planes) res.planes = [planeTex(gl), planeTex(gl), planeTex(gl)];
    const nv = pl.format === "NV12";
    const cw = (pl.w + 1) >> 1, ch = (pl.h + 1) >> 1;
    const sizes = nv ? [[pl.w, pl.h, 1], [cw, ch, 2]] : [[pl.w, pl.h, 1], [cw, ch, 1], [cw, ch, 1]];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    sizes.forEach(([w, h, n], i) => {
      gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, res.planes[i]); gl.bindSampler(i, null);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, pl.layout[i].stride / n);
      gl.texImage2D(gl.TEXTURE_2D, 0, n === 1 ? gl.R8 : gl.RG8, w, h, 0, n === 1 ? gl.RED : gl.RG, gl.UNSIGNED_BYTE, pl.buf, pl.layout[i].offset);
    });
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    if (nv) { gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, res.planes[2]); gl.bindSampler(2, null); }
    return nv;
  }
  function encoding(gl, t) {
    let e = encOf.get(t);
    if (e !== undefined) return e;
    const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING), fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    e = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prev); gl.deleteFramebuffer(fb);
    encOf.set(t, e);
    return e;
  }
  function direct(gl, t, src) {
    const prev = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, prev);
  }
  // ?yuvupload=1 self-check, on the 30th, 600th and 3000th planes upload: the same frame converted by Chrome
  // (texImage2D of the VideoFrame, the old path) and by the shader, both read back from Unity's texture; logged as
  // "yuv check" (mean and max channel difference, share of pixels off by more than 8/255). The old path's picture is
  // what stays in the texture that frame.
  let yuvN = 0;
  const yuvCheckDue = () => { yuvN++; return yuvN === 30 || yuvN === 600 || yuvN === 3000; };
  function yuvCheck(gl, t, src, w, h, dec) {
    const read = () => { const b = new Uint8Array(w * h * 4); gl.bindFramebuffer(gl.READ_FRAMEBUFFER, res.fb);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
    try {
      const a = read();
      gl.activeTexture(gl.TEXTURE0);
      if (!res.stage) {
        res.stage = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, res.stage);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      gl.bindTexture(gl.TEXTURE_2D, res.stage); gl.bindSampler(0, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, res.fb);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.useProgram(res.p); gl.uniform1i(res.uS, 0); gl.uniform1i(res.uH, h); gl.uniform1i(res.uDec, dec);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const b = read();
      let sum = 0, max = 0, off8 = 0, n = 0;
      for (let i = 0; i < a.length; i += 4) {
        let m = 0;
        for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); sum += d; if (d > m) m = d; }
        if (m > max) max = m; if (m > 8) off8++; n++;
      }
      const r = { n: yuvN, meanDiff: +(sum / (3 * n)).toFixed(3), maxDiff: max, over8Pct: +(100 * off8 / n).toFixed(3) };
      stats.yuvCheck = (stats.yuvCheck || []).concat([r]);
      log("yuv check " + JSON.stringify(r));
    } catch (e) { log("yuv check failed: " + e.message); }
  }
  // gl: the client's WebGL2 context; t: Unity's texture (w x h, the picture's size); src: the picture
  return function upload(gl, t, src, w, h, mode, pl) {
    // Every picture goes through our own staging texture, uploaded with texImage2D (a mutable texture), then a draw
    // into Unity's texture. On the Linux/NVIDIA viewer (Chrome, ANGLE on GL) texSubImage2D from a video or VideoFrame
    // reads the frame back through the CPU (35-50 ms per 1080p frame) while texImage2D copies on the GPU (~0.3 ms):
    // mm-eval/linux/uploadbench. Unity's own texture is immutable (texSubImage2D only), hence the staging draw.
    // ?srgbupload=direct: the old direct texSubImage2D, for comparison.
    if (mode === "direct" || !(gl instanceof WebGL2RenderingContext)) { direct(gl, t, src); return "direct"; }
    const t0 = performance.now();
    if (qProf) {   // ?qprof=1: time each state query on its own (diagnostics)
      const q = (name, fn) => { const a = performance.now(); fn(); upQ[name] = (upQ[name] || 0) + performance.now() - a; };
      q("encoding", () => encoding(gl, t));
      for (const [n, k] of [["draw", gl.DRAW_FRAMEBUFFER_BINDING], ["read", gl.READ_FRAMEBUFFER_BINDING], ["prog", gl.CURRENT_PROGRAM], ["vao", gl.VERTEX_ARRAY_BINDING],
                            ["unit", gl.ACTIVE_TEXTURE], ["tex", gl.TEXTURE_BINDING_2D], ["samp", gl.SAMPLER_BINDING], ["ub", gl.PIXEL_UNPACK_BUFFER_BINDING],
                            ["vp", gl.VIEWPORT], ["mask", gl.COLOR_WRITEMASK]]) q(n, () => gl.getParameter(k));
      for (const [n, k] of [["blend", gl.BLEND], ["depth", gl.DEPTH_TEST], ["scissor", gl.SCISSOR_TEST], ["cull", gl.CULL_FACE], ["stencil", gl.STENCIL_TEST],
                            ["rdiscard", gl.RASTERIZER_DISCARD], ["polyoff", gl.POLYGON_OFFSET_FILL], ["a2c", gl.SAMPLE_ALPHA_TO_COVERAGE], ["scov", gl.SAMPLE_COVERAGE]]) q(n, () => gl.isEnabled(k));
      q("align", () => gl.getParameter(gl.UNPACK_ALIGNMENT)); q("rowlen", () => gl.getParameter(gl.UNPACK_ROW_LENGTH)); q("flipy", () => gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL));
    }
    const dec = encoding(gl, t) === gl.SRGB ? 1 : 0;
    if (!res || res.gl !== gl) res = init(gl);
    // the client's state, put back exactly afterwards (Unity tracks GL state on its side)
    const S = {
      draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), read: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
      vp: shadowOf(gl).vp, prog: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      unit: gl.getParameter(gl.ACTIVE_TEXTURE), mask: shadowOf(gl).mask,
    };
    gl.activeTexture(gl.TEXTURE0);
    const tex0 = gl.getParameter(gl.TEXTURE_BINDING_2D), samp0 = gl.getParameter(gl.SAMPLER_BINDING);
    if (pl && (pl.w !== w || pl.h !== h)) pl = null;
    // the planes path also binds units 1-2 and sets pixel-store state: saved here, put back in finally
    const T12 = pl ? [1, 2].map((i) => { gl.activeTexture(gl.TEXTURE0 + i); return [gl.getParameter(gl.TEXTURE_BINDING_2D), gl.getParameter(gl.SAMPLER_BINDING)]; }) : null;
    const PS = pl ? [gl.UNPACK_ALIGNMENT, gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_FLIP_Y_WEBGL, gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL]
      .map((k) => [k, shadowOf(gl).ps(k)]) : null;
    if (pl) gl.activeTexture(gl.TEXTURE0);
    const CAPS = [gl.BLEND, gl.DEPTH_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST, gl.RASTERIZER_DISCARD,
                  gl.POLYGON_OFFSET_FILL, gl.SAMPLE_ALPHA_TO_COVERAGE, gl.SAMPLE_COVERAGE];
    const caps = CAPS.map((c) => gl.isEnabled(c));
    const t1 = performance.now(); upT.query += t1 - t0;
    try {
      if (!res.stage) {
        res.stage = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, res.stage);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      res.w = w; res.h = h;
      if (pl) {
        const ub = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING); if (ub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
        const nv = uploadPlanes(gl, pl);
        if (ub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, ub);
        const t2 = performance.now(); upT.tex += t2 - t1;
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, res.fb);
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        gl.viewport(0, 0, w, h);
        for (const c of CAPS) gl.disable(c);
        gl.colorMask(true, true, true, true);
        const Y = res.y, k = yuvMatrix(pl.cs);
        gl.useProgram(res.py); gl.uniform1i(Y.sy, 0); gl.uniform1i(Y.su, 1); gl.uniform1i(Y.sv, 2);
        gl.uniform1i(Y.h, h); gl.uniform1i(Y.dec, dec); gl.uniform1i(Y.nv, nv ? 1 : 0); gl.uniform2f(Y.lsz, w, h);
        gl.uniformMatrix3fv(Y.m, false, k.m); gl.uniform3fv(Y.off, k.off);
        gl.bindVertexArray(res.vao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        upT.draw += performance.now() - t2;
        if (yuvCheckDue()) yuvCheck(gl, t, src, w, h, dec);
        return dec ? "yuv-srgb" : "yuv-linear";
      }
      gl.bindTexture(gl.TEXTURE_2D, res.stage);
      gl.bindSampler(0, null);
      const ub = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING); if (ub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);     // rows as in the picture (top first)
      if (ub) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, ub);
      const t2 = performance.now(); upT.tex += t2 - t1;
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, res.fb);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.viewport(0, 0, w, h);
      for (const c of CAPS) gl.disable(c);
      gl.colorMask(true, true, true, true);
      gl.useProgram(res.p); gl.uniform1i(res.uS, 0); gl.uniform1i(res.uH, h); gl.uniform1i(res.uDec, dec);
      gl.bindVertexArray(res.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);                                           // flips rows like UNPACK_FLIP_Y
      upT.draw += performance.now() - t2;
    } finally {
      const t3 = performance.now();
      gl.bindVertexArray(S.vao); gl.useProgram(S.prog);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, S.draw); gl.bindFramebuffer(gl.READ_FRAMEBUFFER, S.read);
      gl.viewport(S.vp[0], S.vp[1], S.vp[2], S.vp[3]);
      gl.colorMask(S.mask[0], S.mask[1], S.mask[2], S.mask[3]);
      CAPS.forEach((c, i) => (caps[i] ? gl.enable(c) : gl.disable(c)));
      if (PS) for (const [k, v] of PS) gl.pixelStorei(k, v);
      if (T12) T12.forEach(([tx, sp], j) => { gl.activeTexture(gl.TEXTURE1 + j); gl.bindSampler(1 + j, sp); gl.bindTexture(gl.TEXTURE_2D, tx); });
      gl.activeTexture(gl.TEXTURE0);
      gl.bindSampler(0, samp0); gl.bindTexture(gl.TEXTURE_2D, tex0); gl.activeTexture(S.unit);
      upT.restore += performance.now() - t3;
    }
    return dec ? "stage-srgb" : "stage-linear";
  };
}

const videoUpload = makeVideoUploader();
let lastDrawn = -1;
// ?upskip=1: the client calls upload once per animation frame (about 60 per second), while new video frames arrive
// 35-45 times a second; each upload costs about 10 ms on the Linux/NVIDIA viewer. A held VideoFrame is a new object
// for every new frame and never changes, so uploading the same one into the same texture again is skipped (a canvas
// can change under the same object: never skipped).
const uploadedVF = new WeakMap();   // Unity texture -> the VideoFrame last uploaded into it
const upSkip = params.get("upskip") === "1";
// ?yuvupload=1: VideoFrame -> its YUV planes copied out ({ format, w, h, buf, layout, cs }); buffers are reused
const yuvUpload = params.get("yuvupload") === "1";
const planesOf = new WeakMap(), planePool = [];
const releasePlanes = (pl) => { if (pl && !pl.freed) { pl.freed = true; if (planePool.length < 6) planePool.push(pl.buf); } };
async function copyPlanes(vf) {
  if (!/^(I420|NV12)$/.test(vf.format || "")) return null;
  const size = vf.allocationSize();
  let buf = null;
  while (planePool.length) { const b = planePool.pop(); if (b.byteLength === size) { buf = b; break; } }
  if (!buf) buf = new Uint8Array(size);
  const layout = await vf.copyTo(buf);
  const r = vf.visibleRect;
  return { format: vf.format, w: r.width, h: r.height, buf, layout, cs: vf.colorSpace ? vf.colorSpace.toJSON() : null, freed: false };
}

window.uiOnlyWeb = {
  video: videoForClient,
  // the client's per-frame video upload (?srgbupload=direct: the old direct upload, for comparison)
  upload(gl, t, src) {
    const tp = performance.now();
    const img = src && src.__vf ? src.__vf : src;   // the held VideoFrame behind its stand-in
    if (upSkip && typeof VideoFrame === "function" && img instanceof VideoFrame && uploadedVF.get(t) === img) {
      stats.uploadsSkipped = (stats.uploadsSkipped || 0) + 1; prof.upSkips++;
    } else {
      const pl = yuvUpload && typeof VideoFrame === "function" && img instanceof VideoFrame ? planesOf.get(img) : null;
      stats.uploadPath = videoUpload(gl, t, img, srcW(img), srcH(img), params.get("srgbupload"), pl && !pl.freed ? pl : null);
      if (upSkip && typeof VideoFrame === "function" && img instanceof VideoFrame) uploadedVF.set(t, img); else uploadedVF.delete(t);
      prof.upMs += performance.now() - tp; prof.ups++;
    }
    // track source: a shown frame is a held frame the client draws for the first time (each with its exact UI state)
    if ((src === heldFrame || src === heldProxy) && heldFrame.frame !== lastDrawn) {
      lastDrawn = heldFrame.frame; stats.drawnFrames = (stats.drawnFrames || 0) + 1;
      if (!fallbackOn) closeTaps(heldFrame.frame, null);
      if (bench.on && stats.frameSource === "track") bench.frames.push({ t: performance.now(), f: heldFrame.frame, ui: pushedFrame, show: null });
    }
    return 1;
  },
  onEmit(channel, json) {
    if (channel === "applied") {
      stats.applied++;
      if (bench.on) {
        const a = JSON.parse(json);
        bench.applied.push({ t: performance.now(), src: a.srcFrame, ms: a.applyMs });
      }
    }
    else if (channel === "event") { stats.events++; log("client " + json.substr(0, (json.startsWith('{"k":"web-render"') || json.startsWith('{"k":"web-frame"')) ? 8000 : 200)); }
    else if (channel === "probe") {   // diagnostics: the client's own rendered frame (remote play saves it)
      const bin = atob(json), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      fetch("/api/view?layer=probe", { method: "POST", body: bytes }).catch(() => {});
    }
    else if (channel === "capture") { const c = JSON.parse(json); readFrame(c); captures.push(c.seq); captureWaiters.get(c.seq)?.(c); }
    else log("client " + channel + " " + json.substr(0, 200));
  },
  onResize(w, h) {
    if (params.get("legacysize") === "1") { const c = $("unity"); c.width = w; c.height = h; }
    W = w; H = h; layout();
    log("client resolution " + w + "x" + h);
  },
};

let videoInClient = false;   // live mode with the UI client: the client composites video and UI
const early = [];   // messages that arrive while the client is still loading (the preamble usually does)
function push(json) {
  if (!unity) { early.push(json); return; }   // everything, in order: states are deltas of each other
  unity.SendMessage("__UiOnlyWebFeed", "Push", json);
  stats.pushed++;
}

function loadScript(src) {
  return new Promise((ok, fail) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = fail; document.body.appendChild(s); });
}

async function startClient() {
  phase = "loading client";
  if (!info.client) { log("no browser client build (run: uiclient.py stream build " + info.game + " --client)"); return; }
  const c = $("unity");
  c.width = W; c.height = H; c.style.width = W + "px"; c.style.height = H + "px";
  let files = info.client;
  if (info.static) {
    // static hosting: file paths are relative to the game's folder; large files come in parts
    const rel = (x) => typeof x === "string" ? info.base + x : x;
    partProgress.total = ["data", "code", "framework"].reduce((n, k) => n + (typeof files[k] === "object" ? files[k].size : 0), 0);
    files = { loader: versioned(rel(files.loader)), framework: versioned(rel(files.framework)),
              code: await joinedUrl(rel(files.code), "application/wasm"), data: await joinedUrl(rel(files.data), "application/octet-stream") };
  }
  // ?buildbase=<origin>: the client build from a local copy on the viewer machine (mm-eval: build_cache.py), so the
  // hundreds of MB are not loaded over the link that also carries the stream; same files, same names
  const bb = params.get("buildbase");
  if (bb && !info.static) {
    const local = (u) => typeof u === "string" && u.startsWith("/client/Build/") ? bb + "/" + info.game + u.slice("/client".length) : u;
    files = { ...files, loader: local(files.loader), framework: local(files.framework), code: local(files.code), data: local(files.data) };
    log("client build from " + bb);
  }
  c.addEventListener("webglcontextlost", () => setFallback(true, "WebGL context lost"));
  try { await loadScript(files.loader); }
  catch (e) { setFallback(true, "client loader failed"); return; }
  if (params.get("fallback")) setTimeout(() => setFallback(true, "test"), Number(params.get("fallback")) * 1000);
  try { unity = await createUnityInstance(c, {
    dataUrl: files.data, frameworkUrl: files.framework, codeUrl: files.code,
    companyName: "uiclient", productName: info.product + " UI client", productVersion: "1",
    devicePixelRatio: params.get("legacysize") === "1" ? 1 : unityPixelRatio, matchWebGLToCanvasSize: params.get("legacysize") !== "1",
    webglContextAttributes: { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: params.get("capture") === "1" || params.get("remote") === "1" || !!params.get("refs") },
    keyboardListeningElement: c,   // not window: keys are for the game, never for the mirror client
  }, (p) => {
    $("panel").dataset.loading = Math.round(p * 100);
    if (p >= 0.9 && !startClient.reported90) { startClient.reported90 = true; report("client-90", { ms: Math.round(performance.now() - pageT0) }); }
    if (params.get("mode") !== "replay") setStatus(p < 1 ? "Loading the game client: " + Math.round(p * 100) + "%" : "");
  }); }
  catch (e) { log("UI client failed: " + e); setFallback(true, "client failed to start"); return; }
  if (pcRef && pcRef.iceConnectionState !== "connected" && pcRef.iceConnectionState !== "completed") setStatus("Connecting to the game...");
  report("client-loaded", { ms: Math.round(performance.now() - pageT0) });
  phase = "client loaded";
  log("UI client loaded" + (early.length ? "; " + early.length + " early messages delivered" : ""));
  // without the video layer the client still gets its camera safety settings
  const diag = params.get("diag") === "1" ? ',"diag":true' : "";   // ?diag=1: render reports + frame probes every 5 s
  if (!videoInClient) push('{"k":"web-video","on":false' + diag + "}");
  if (videoInClient) {
    // live: the client draws the world video itself, under the UI; the <video> element keeps decoding, unseen
    push('{"k":"web-video","on":true,"band":' + BAND + diag + "}");
    applyView();
  }
  for (const m of early.splice(0)) push(m);
}

// ------------------------------------------------------------------------------------------ replay (offline)
async function fetchLines(url, gz) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + " " + r.status);
  let body = r.body;
  if (gz) body = body.pipeThrough(new DecompressionStream("gzip"));
  const text = body.pipeThrough(new TextDecoderStream());
  const reader = text.getReader();
  let buf = "";
  return {
    async next() {
      for (;;) {
        const i = buf.indexOf("\n");
        if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.length) return l; continue; }
        const { value, done } = await reader.read();
        if (done) { const l = buf; buf = ""; return l.length ? l : null; }
        buf += value;
      }
    },
  };
}

function head(line) {
  const seq = /"seq":(\d+)/.exec(line), t = /"t":([0-9.eE+-]+)/.exec(line);
  return { seq: seq ? +seq[1] : 0, t: t ? +t[1] : 0 };
}

async function inlineBlob(asset) {
  const d = JSON.parse(asset);
  if (!d.blob || d.blobB64) return asset;
  const r = await fetch("/session/" + d.blob);
  if (!r.ok) { log("missing blob " + d.blob); return asset; }
  const bytes = new Uint8Array(await r.arrayBuffer());
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  d.blobB64 = btoa(s);
  return JSON.stringify(d);
}

// ?capture=1 (validation, `uiclient.py stream check`): every snapshot is applied in its own frame (as the desktop
// replay-capture run does); at each snapshot the game captured, the client sends its frame and measurements,
// which the server saves in the desktop client's layout for compare.py.
const captures = [], captureWaiters = new Map();
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

function webglRenderer() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  } catch (e) { return null; }
}

// The drawing buffer exactly as Unity rendered it, read in the same task as the client's capture event (end of
// the captured frame; the buffer is kept with preserveDrawingBuffer in capture mode): RGBA, bottom row first,
// without browser compositing or unpremultiplying. Games whose player renders into an offscreen buffer that is
// presented later read black here (see docs/STREAMING.md).
function readFrame(c) {
  const canvas = $("unity"), gl = canvas.getContext("webgl2");
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const prev = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev);
  let s = ""; for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode.apply(null, px.subarray(i, i + 0x8000));
  c.rgba = btoa(s); c.w = w; c.h = h;
}

async function captureAt(seq, line) {
  const got = new Promise((ok) => { captureWaiters.set(seq, ok); setTimeout(() => ok(null), 30000); });
  push(line);
  const c = await got;
  captureWaiters.delete(seq);
  if (!c) { log("capture " + seq + ": no frame from the client"); return false; }
  await fetch("/api/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(c) });
  return true;
}

async function runReplay() {
  phase = "replay";
  const capture = params.get("capture") === "1";
  const hello = await (await fetch("/session/session.json")).text();
  if (capture) push('{"k":"web-capture","on":true}');
  push(hello);
  const assets = [];
  const al = await fetchLines("/session/assets.jsonl", false);
  for (let l; (l = await al.next()) !== null;) assets.push({ seq: head(l).seq, line: l });
  assets.sort((a, b) => a.seq - b.seq);
  log("replay: " + assets.length + " runtime assets");
  const snaps = await fetchLines("/session/snapshots.jsonl.gz", true);
  let t0src = -1, t0 = 0, ai = 0, n = 0;
  let captured = 0, missed = 0;
  for (let l; (l = await snaps.next()) !== null;) {
    const h = head(l);
    while (ai < assets.length && assets[ai].seq <= h.seq) push(await inlineBlob(assets[ai++].line));
    if (capture) {
      if (l.includes('"cap":true')) { if (await captureAt(h.seq, l)) captured++; else missed++; }
      else { push(l); await nextFrame(); }
    } else {
      if (t0src < 0) { t0src = h.t; t0 = performance.now(); }
      const wait = (h.t - t0src) * 1000 - (performance.now() - t0);
      if (wait > 1) await new Promise((r) => setTimeout(r, wait));
      push(l);
    }
    n++;
  }
  log("replay finished: " + n + " snapshots" + (capture ? ", " + captured + " captured, " + missed + " missed" : ""));
  if (capture)
    await fetch("/api/report", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "replay-capture", summary: { snapshots: n, captured, missed, webgl: webglRenderer(), userAgent: navigator.userAgent },
                             pageLog: $("log").textContent.slice(-20000) }) });
}

// ------------------------------------------------------------------------------------------ live UI state
// UI states arrive in order: keyframes ("snap") and deltas ("delta") against the previous state. None may be
// skipped, so they are queued in arrival order; on every shown video frame, every queued state up to that frame is
// pushed (lockstep: the client then holds the state of exactly the frame on screen). A keyframe makes the states
// before it unnecessary. ?sync=latest pushes each state as soon as it arrives (lower UI latency; UI may lead).
const syncMode = params.get("sync") || "lockstep";
const stateQueue = [];   // {f, text, key}
let pushedFrame = -1, newestFrame = -1;
const parts = new Map();

function onUiMessage(text) {
  if (text.charCodeAt(0) === 35) {                     // "#id/i/n\n" chunk of a long message
    const nl = text.indexOf("\n"), [id, i, n] = text.slice(1, nl).split("/").map(Number);
    let p = parts.get(id); if (!p) parts.set(id, (p = []));
    p[i] = text.slice(nl + 1);
    if (p.filter((x) => x !== undefined).length < n) return;
    parts.delete(id);
    text = p.join("");
  }
  stats.uiMessages = (stats.uiMessages || 0) + 1;
  const key = text.startsWith('{"k":"snap"');
  if (!key && !text.startsWith('{"k":"delta"')) { push(text); return; }   // hello, assets, material states: in order, now
  const m = /"frame":(\d+)/.exec(text);
  const f = m ? +m[1] : 0;
  newestFrame = Math.max(newestFrame, f);
  stats.uiStateChars = (stats.uiStateChars || 0) + text.length;
  if (key) stats.uiKeyframes = (stats.uiKeyframes || 0) + 1;
  if (syncMode === "latest") { push(text); pushedFrame = f; return; }
  stateQueue.push({ f, text, key });
}

// Exact pairing (current game copies, ?sync=lockstep): each video frame's tag says how many frames back its UI state
// is. The frame is used only once that state has arrived: its UI states are pushed and the frame is copied into
// heldFrame, which is what the client draws (the <video> element runs on regardless). A frame whose state has not
// arrived is skipped, so the screen always shows a video frame with exactly the UI the game showed with it.
let heldFrame = null, exactPairing = false;
// Track frame source: the held frame is kept as the decoded VideoFrame itself (a clone) and handed to the client's
// upload as is (GPU to GPU), instead of being drawn into the 2D canvas first: with the canvas in between, each upload
// took about 10 ms on the Linux/NVIDIA viewer. The canvas is filled from it only when a capture needs to draw on it
// (heldCanvas). The client sees a stand-in with the <video> fields it reads; upload() unwraps it.
let heldVF = null, canvasOverride = false;
const heldProxy = { readyState: 4, __vf: null, frame: -1 };
Object.defineProperties(heldProxy, { videoWidth: { get: () => heldFrame ? heldFrame.width : 0 }, videoHeight: { get: () => heldFrame ? heldFrame.height : 0 } });
function heldCanvas() {   // the held picture as the 2D canvas (captures draw over it); the client shows the canvas until the next frame
  if (heldVF && heldFrame.stale) { heldFrame.ctx.drawImage(heldVF, 0, 0, heldFrame.width, heldFrame.height); heldFrame.stale = false; }
  canvasOverride = true;
  return heldFrame;
}
function holdFrame(v) {
  if (!heldFrame) {
    heldFrame = document.createElement("canvas");
    Object.defineProperties(heldFrame, { videoWidth: { get: () => heldFrame.width }, videoHeight: { get: () => heldFrame.height }, readyState: { value: 4 } });
    heldFrame.ctx = heldFrame.getContext("2d");
  }
  // the game may send the world at a lower resolution when bandwidth is low (-uionlyStreamWorldScale): the held frame
  // keeps the largest size seen, so the client's picture (and its tag-band crop) stays the same size
  const w = Math.max(fullVideo.w, srcW(v)), h = Math.max(fullVideo.h, srcH(v));
  if (heldFrame.width !== w || heldFrame.height !== h) { heldFrame.width = w; heldFrame.height = h; }
  const tp = performance.now();
  if (heldVF) { releasePlanes(planesOf.get(heldVF)); heldVF.close(); heldVF = null; }
  canvasOverride = false;
  if (typeof VideoFrame === "function" && v instanceof VideoFrame && srcW(v) === w && srcH(v) === h && params.get("heldvf") !== "0") {
    heldVF = v.clone(); heldProxy.__vf = heldVF; heldFrame.stale = true;
    const pl = planesOf.get(v); if (pl) { planesOf.set(heldVF, pl); pl.held = true; }
  } else {
    heldFrame.ctx.drawImage(v, 0, 0, w, h); heldFrame.stale = false;
  }
  prof.holdMs += performance.now() - tp; prof.holds++; stats.heldFrames = (stats.heldFrames || 0) + 1;
}
let pairingPaused = false;   // a paired reference capture is in progress (bench only): the shown picture stays as it is
onVideoFrame((f, meta, d) => {
  if (syncMode !== "lockstep" || params.get("ui") === "0" || pairingPaused || fallbackOn) return;   // no UI channel (pixel streaming), or the fallback: nothing to pair
  if (d !== null && d !== undefined) {
    exactPairing = true;
    const need = d < 63 ? f - d : Infinity;
    if (!(newestFrame >= need)) { stats.uiWaitSkipped = (stats.uiWaitSkipped || 0) + 1; return; }   // its UI state is not here yet
    stats.uiExactFrames = (stats.uiExactFrames || 0) + 1;
  }
  if (exactPairing) { holdFrame(frameSrc || $("video")); heldFrame.frame = heldProxy.frame = f; }
  if (!stateQueue.length) return;
  let n = 0;
  while (n < stateQueue.length && stateQueue[n].f <= f) n++;
  if (!n) { if (pushedFrame < 0) stats.uiAhead = (stats.uiAhead || 0) + 1; return; }   // no state for this frame yet
  let from = 0;
  for (let i = n - 1; i >= 0; i--) if (stateQueue[i].key) { from = i; break; }     // newest keyframe up to f
  for (let i = from; i < n; i++) push(stateQueue[i].text);
  pushedFrame = stateQueue[n - 1].f;
  stateQueue.splice(0, n);
  stats.uiLagFrames = f - pushedFrame;
});

// One connection attempt: a new peer connection, offer, answer (through the relay when the page is remote, else
// through the page's own server). The data channels are new each time; input and frame watching are bound once.
async function connectOnce() {
  const pc = new RTCPeerConnection({ iceServers: (info && info.ice) || [] });
  try { return await connectWith(pc); }
  catch (e) { try { pc.close(); } catch (_) { /* already closed */ } throw e; }   // browsers limit open connections
}

// One DEFLATE stream for all messages of a channel: each message is the stream's output for one text, flushed, so
// reading exactly the text's length returns it without waiting for later messages.
function uiStream() {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter(), reader = ds.readable.getReader(), dec = new TextDecoder();
  let buf = new Uint8Array(0);
  return async (bytes, len) => {
    writer.write(bytes);
    while (buf.length < len) {
      const { value, done } = await reader.read();
      if (done) throw new Error("UI stream ended");
      const nb = new Uint8Array(buf.length + value.length); nb.set(buf); nb.set(value, buf.length); buf = nb;
    }
    const out = buf.subarray(0, len);
    buf = buf.slice(len);
    return dec.decode(out);
  };
}

async function connectWith(pc) {
  pc.addTransceiver("video", { direction: "recvonly" });
  if (params.get("input") !== "0") setupInput(pc.createDataChannel("input", { ordered: true }));
  if (params.get("ui") !== "0") {
    const ui = pc.createDataChannel("ui", { ordered: true });
    ui.onopen = () => log("UI channel open");
    // compressed states arrive as binary messages (first byte 0, then raw DEFLATE of the UTF-8 text); they are inflated
    // asynchronously, so every message goes through one promise chain to keep arrival order
    ui.binaryType = "arraybuffer";
    let uiChain = Promise.resolve();
    const inflate = uiStream();   // this channel's DEFLATE stream (the game starts a new one per connection)
    const partsOf = new Map();
    ui.onmessage = (e) => {
      const data = e.data;
      uiChain = uiChain.then(async () => {
        if (typeof data === "string") { onUiMessage(data); return; }
        let b = new Uint8Array(data);
        stats.uiWireBytes = (stats.uiWireBytes || 0) + b.length;
        if (b[0] === 2) {   // part of a large message: id, index, count (2 bytes each), then the slice
          const id = (b[1] << 8) | b[2], i = (b[3] << 8) | b[4], n = (b[5] << 8) | b[6];
          let p = partsOf.get(id); if (!p) partsOf.set(id, (p = []));
          p[i] = b.subarray(7);
          if (p.filter((x) => x).length < n) return;
          partsOf.delete(id);
          const all = new Uint8Array(p.reduce((a, x) => a + x.length, 0));
          let at = 0; for (const x of p) { all.set(x, at); at += x.length; }
          b = all;
        }
        let text;
        if (b[0] === 1) {   // byte 1, the text's length (LEB128), the stream's bytes for it
          let len = 0, shift = 0, i = 1;
          for (;; i++) { len += (b[i] & 0x7F) * 2 ** shift; shift += 7; if (!(b[i] & 0x80)) break; }
          text = await inflate(b.subarray(i + 1), len);
        } else {            // byte 0: one message compressed on its own (earlier game copies)
          const body = new Blob([b.subarray(1)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
          text = await new Response(body).text();
        }
        stats.uiInflatedChars = (stats.uiInflatedChars || 0) + text.length;
        onUiMessage(text);
      }).catch((err) => log("ui message: " + err));
    };
  }
  pc.ontrack = (e) => {
    $("video").srcObject = e.streams[0] || new MediaStream([e.track]);
    if (e.track.kind === "video") { videoTrack = e.track; if (trackFrames) trackFrames(e.track); }
    // play frames as soon as they can be decoded: on mobile networks the browser otherwise grows its playout
    // buffer with the network's jitter (hundreds of ms). ?jitterms=N sets another target (ms).
    const target = params.get("jitterms") !== null ? +params.get("jitterms") : 0;
    try { if ("jitterBufferTarget" in e.receiver) e.receiver.jitterBufferTarget = target; else e.receiver.playoutDelayHint = target / 1000; } catch (_) { /* not supported */ }
    log("video track");
  };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((ok) => {
    if (pc.iceGatheringState === "complete") return ok();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && ok();
    setTimeout(ok, 4000);
  });
  // ?nohost=1 (test): no local-network candidates on either side, so the connection must use public addresses
  // (STUN) or a TURN relay, as between a phone on mobile data and the game machine
  const noHost = params.get("nohost") === "1";
  const dropHost = (x) => noHost ? x.split("\r\n").filter((l) => !/^a=candidate:.* typ host/.test(l)).join("\r\n") : x;
  const sdp = dropHost(pc.localDescription.sdp);
  const answer = dropHost(signalUrl() ? await relayOffer(sdp) : await localOffer(sdp));
  await pc.setRemoteDescription({ type: "answer", sdp: answer });
  const kinds = (sdp.match(/typ (host|srflx|relay)/g) || []).map((x) => x.slice(4));
  log("signaling done (" + (signalUrl() ? "relay" : "local") + "; candidates offered: " + [...new Set(kinds)].join(", ") + ")");
  return pc;
}

async function localOffer(sdp) {
  // the game may still be starting (its signaling not up yet: 502): retry for up to a minute
  for (let tries = 0; ; tries++) {
    const r = await fetch("/offer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdp }) });
    const ans = await r.json();
    if (r.ok) return ans.sdp;
    if (r.status !== 502 || tries >= 150) throw new Error("offer failed: " + (ans.error || r.status));
    setStatus(tries < 3 ? "Waiting for the game to start..." : "The game is not running on the game machine. Waiting for it to start again...");
    await new Promise((ok) => setTimeout(ok, 2000));
  }
}

// ---- relay signaling (message format: python/remote.py)
const APP = "uiclient-stream";
const pageId = "page-" + Math.random().toString(36).slice(2, 10);
let relay = null;
const relayWaiters = [];
function signalUrl() { return params.get("signal") || (info && info.signal) || ""; }
function hostId() { return "host-" + (params.get("code") || (info && info.code) || ""); }
function relaySocket() {
  if (relay && relay.readyState <= 1) return relay;
  relay = new WebSocket(signalUrl());
  relay.onmessage = async (e) => {
    let m;
    try { m = JSON.parse(typeof e.data === "string" ? e.data : await e.data.text()); } catch (_) { return; }
    if (!m || m.app !== APP || m.to !== pageId) return;
    for (const w of relayWaiters.slice())
      if (w.type === m.type || m.type === "error") { relayWaiters.splice(relayWaiters.indexOf(w), 1); w.done(m); }
  };
  relay.onclose = () => log("relay connection closed");
  return relay;
}
function relaySend(msg) {
  const ws = relaySocket();
  const text = JSON.stringify(Object.assign({ app: APP, v: 1, from: pageId, to: hostId() }, msg));
  if (ws.readyState === 1) ws.send(text); else ws.addEventListener("open", () => ws.send(text), { once: true });
}
function relayWait(type, ms) {
  return new Promise((done, fail) => {
    const w = { type, done };
    relayWaiters.push(w);
    setTimeout(() => {
      const i = relayWaiters.indexOf(w);
      if (i >= 0) { relayWaiters.splice(i, 1); fail(new Error("no " + type + " from the game")); }
    }, ms);
  });
}
async function hmacHex(key, text) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function findGame() {
  // the relay (a sleeping free server) or the game machine may still be waking up
  for (let i = 0; ; i++) {
    setStatus(i ? "Looking for the game (code " + hostId().slice(5) + ")..." : "Connecting...");
    relaySend({ type: "hello" });
    try {
      const m = await relayWait("here", 3000);
      if (m.running === false) {
        setStatus("The game is not running on the game machine. Waiting for it to start again...");
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      return m;
    } catch (e) { if (i >= 40) throw new Error("the game did not answer on the relay (is it running? is the code right?)"); }
  }
}

async function relayOffer(sdp) {
  const here = await findGame();
  log("game found: " + (here.game || "?"));
  setStatus("Connecting to the game...");
  relaySend({ type: "offer", sdp, mac: await hmacHex(params.get("key") || "", sdp) });
  const m = await relayWait("answer", 30000);
  if (m.type === "error") throw new Error(m.error);
  return m.sdp;
}

// ---- supervision: reconnect after failures and network changes (e.g. cell handovers, Wi-Fi <-> mobile data)
let videoStarted = false;
let offlineUntil = 0;   // test drops (?drop=): no connection attempts until then, as with no network at all
async function startVideo() {
  let delay = 1000;
  for (;;) {
    let pc = null;
    while (performance.now() < offlineUntil) await new Promise((r) => setTimeout(r, 200));
    try {
      const tc = performance.now();
      pc = await connectOnce();
      pcRef = pc;
      report("connected", { ms: Math.round(performance.now() - tc), attempt: delay });
      const open = bench.drops && bench.drops.find((d) => d.connectedAt === undefined && d.lostAt !== undefined);
      if (open) { open.connectedAt = performance.now(); open.applied0 = stats.applied; open.frames0 = stats.videoFrames; }
      stateQueue.length = 0; pushedFrame = -1; newestFrame = -1; parts.clear();   // the new UI channel starts with a keyframe
      if (!videoStarted) { videoStarted = true; watchFrames(); }
      setStatus("");
      const connectedAt = performance.now();
      await new Promise((lost) => {
        let timer = null, timerFor = null, ended = false;
        const end = (why) => { if (ended) return; ended = true; clearTimeout(timer); report("lost", { why }); lost(); };   // reported once
        const arm = (key, ms, why) => { if (timerFor !== key) { clearTimeout(timer); timerFor = key; timer = setTimeout(() => end(why), ms); } };
        const check = () => {
          if (ended) return;
          const st = pc.iceConnectionState;
          if (st === "failed" || st === "closed") return end("ice-" + st);
          if (st === "disconnected") {
            if (timerFor !== st) report("unstable");
            arm(st, 4000, "disconnected-4s");
            setStatus("Connection unstable...");
          }
          // never connected: an offer made while the phone was switching networks (Wi-Fi off, mobile data on) can
          // carry the old network's addresses; its checks then go nowhere and the browser may take long or never to
          // call it failed. A new attempt gathers the current addresses.
          else if (st === "new" || st === "checking") arm("connecting", 10000, "checking-10s");
          else { clearTimeout(timer); timer = timerFor = null; if (st === "connected" || st === "completed") setStatus(""); }
        };
        pc.oniceconnectionstatechange = () => { log("ICE " + pc.iceConnectionState); check(); };
        check();
        // also polled: some ends fire no event (a closed connection, a phone waking from sleep)
        const poll = setInterval(() => { if (pcRef !== pc) clearInterval(poll); else check(); }, 1000);
        window.addEventListener("online", () => setTimeout(() => end("network-changed"), 500), { once: true });
      });
      if (performance.now() - connectedAt > 30000) delay = 1000;
      log("connection lost; reconnecting");
    } catch (e) {
      log("connect: " + (e && e.message || e));
      report("connect-failed", { error: String(e && e.message || e).slice(0, 300) });
    }
    try { if (pc) pc.close(); } catch (_) { /* already closed */ }
    setStatus("Reconnecting...");
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 10000);
  }
}

// Page events for the server's session folder (page-events.jsonl): loads, connections, drops and why, the
// network path, memory and errors, so a session on a phone can be diagnosed afterwards. Live mode only.
const pageT0 = performance.now();
const pageEvents = [];
function report(kind, data) {
  try { reportNow(kind, data); } catch (_) { /* never let diagnostics break the page */ }
}
function reportNow(kind, data) {
  if ((params.get("mode") || (info && info.replay ? "replay" : "live")) !== "live") return;
  const c = navigator.connection || {};
  pageEvents.push(Object.assign({ k: kind, page: pageId, t: Math.round(performance.now() - pageT0), wall: new Date().toISOString(),
                                  net: c.type || c.effectiveType || undefined, path: rtp.path, rttMs: rtp.rttMs,
                                  heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : undefined }, data || {}));
  if (pageEvents.length === 1) setTimeout(flushEvents, 1000);
}
function flushEvents(final) {
  if (!pageEvents.length) return;
  if (info && info.static) {
    // no server behind the page: through the relay to the game machine, once it accepted this page's offer
    if (!pcRef) return;
    relaySend({ type: "events", events: pageEvents.splice(0, 200) });
    return;
  }
  const batch = pageEvents.splice(0), body = JSON.stringify(batch);
  // keepalive only for the last flush as the page goes away: Chrome caps the bytes of all keepalive requests in flight
  // (64 KiB) and rejects every later one, which silently ended the page's event log about 230 s into each run
  fetch("/api/event", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: !!final && body.length < 60000 })
    .catch(() => pageEvents.unshift(...batch));   // offline: kept for the next attempt
}
setInterval(flushEvents, 5000);
addEventListener("pagehide", () => { report("page-hide"); flushEvents(true); });
addEventListener("error", (e) => report("error", { message: String(e.message).slice(0, 300) }));
document.addEventListener("visibilitychange", () => report(document.hidden ? "hidden" : "visible"));

function setStatus(text) {
  const el = $("status");
  if (!el) return;
  el.textContent = text;
  el.style.display = text ? "flex" : "none";
}

// ------------------------------------------------------------------------------------------ input
// Pointer and keyboard on the input layer go to the game (InputInjector.cs); coordinates are 0..1 of the game view,
// top-left origin. Each event carries the game frame on screen, so the server log pairs input with what was seen.
let sendInput = () => {};
let inputChannel = null, inputBound = false;
const pendingTaps = [];
// Clock offset (game timing clock - this page's clock), from the tap whose answer came back fastest: there the trips up
// and down are taken as equal (the usual NTP estimate). Its error is at most half that fastest round trip.
let clockOffset = null, bestRoundTrip = Infinity;
const probeCts = new Set();   // ct of the latency probes sent (?probe=), until their ack
function tapAck(m) {
  const ta = performance.now();
  if (m.rx !== undefined && m.tx !== undefined) {
    const rt = (ta - m.ct) - (m.tx - m.rx);
    if (rt < bestRoundTrip) { bestRoundTrip = rt; clockOffset = ((m.rx - m.ct) + (m.tx - ta)) / 2; }
  }
  // ctWall: the press on the wall clock (epoch ms), to line it up with the viewer's base-path pings
  const probe = probeCts.delete(m.ct);
  if (pendingTaps.length < 50) pendingTaps.push({ ct: m.ct, gf: m.gf, rx: m.rx, tx: m.tx, ta, ackMs: Math.round(ta - m.ct), probe,
                                                  ctWall: Math.round(Date.now() - (ta - m.ct)) });
}
function tapFrameComposed(m) {
  const p = pendingTaps.find((x) => x.ct === m.ct && x.gf === m.gf);
  if (p) { p.tc = m.tc; finishTap(p); }
}
function finishTap(p) {
  if (p.shownAt === undefined || (p.rx !== undefined && p.tc === undefined)) return;   // wait for both: frame shown, "fc"
  pendingTaps.splice(pendingTaps.indexOf(p), 1);
  // totalMs: press -> its result on screen; ackMs: press -> the game's answer; shownMs: the result frame's arrival -> on
  // screen (jitter buffer, decoding). Split of totalMs (= upMs + gameMs + downMs): upMs: press -> the game has it;
  // gameMs: the game has it -> the frame with the result is made (waiting for the frame, rendering); downMs: that frame
  // made -> on this screen (encoding, sending, network, jitter buffer, decoding)
  const o = { totalMs: Math.round(p.shownAt - p.ct), ackMs: p.ackMs, shownMs: p.shownMs, rttMs: rtp.rttMs, framesLate: p.framesLate,
              dispMs: p.dispAt !== undefined ? Math.round((p.dispAt - p.ct) * 10) / 10 : undefined, vsyncMs: p.vsyncMs && Math.round(p.vsyncMs * 100) / 100,
              expDispMs: p.expDisp ? Math.round((p.expDisp - p.ct) * 10) / 10 : undefined, closedBy: p.closedBy,
              probe: p.probe || undefined, ctWall: p.ctWall };
  if (p.tc !== undefined && clockOffset !== null) {
    Object.assign(o, { upMs: Math.round(p.rx - p.ct - clockOffset), gameMs: Math.round(p.tc - p.rx), downMs: Math.round(p.shownAt - (p.tc - clockOffset)),
                       ackDownMs: Math.round(p.ta - (p.tx - clockOffset)), clockErrMs: Math.round(bestRoundTrip / 2),
                       raw: { ct: p.ct, rx: p.rx, tx: p.tx, ta: Math.round(p.ta * 100) / 100, tc: p.tc, shown: Math.round(p.shownAt * 100) / 100 } });
  }
  report("tap", o);
}
// Display time of a tap's result: the rendering frame in which the first picture at least as new as the acked frame is
// handed to the compositor, plus one refresh interval (it scans out at the next vsync). The same estimate for both arms:
// pixel streaming closes the tap in the <video> frame callback; with the UI client compositing (UISplit), when the
// client first draws the held frame (after the pairing wait and the UI state apply), not when the frame is decoded.
// dispAt is on this page's clock. Physical scan-out and panel delay of the monitor are not included.
let vsyncMs = 1000 / 60;
{
  const iv = []; let last = 0;
  const loop = (t) => { if (last) { iv.push(t - last); if (iv.length > 120) iv.shift();
                                    const s = iv.slice().sort((a, b) => a - b); vsyncMs = s[s.length >> 1]; }
                        last = t; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}
function closeTaps(f, meta) {
  if (!pendingTaps.length) return;
  const frameTs = document.timeline && document.timeline.currentTime != null ? document.timeline.currentTime : performance.now();
  for (const p of pendingTaps.slice()) {
    if (p.shownAt !== undefined || f < p.gf) continue;
    Object.assign(p, { shownAt: performance.now(), shownMs: stats.shownMs, framesLate: f - p.gf, frameTs, vsyncMs,
                       dispAt: frameTs + vsyncMs, expDisp: meta && meta.expectedDisplayTime, closedBy: videoInClient && !fallbackOn ? "client" : "video" });
    finishTap(p);
  }
}
onVideoFrame((f, meta) => { if (!videoInClient || fallbackOn) closeTaps(f, meta); });
// ?probe=MS: during the measured window, a no-op key press every MS ms (+0..50% jitter, so probes do not lock to the
// frame clock). "LatencyProbe" maps to no key in the game (X11Input/InputSystemBridge leave it unmapped), so it changes
// nothing; "rp":1 lets it past the game-side input replay; the game still answers it (ack, fc), which closes a tap.
function startProbes(ms) {
  const tick = () => {
    if (!bench.on) return;
    const o = { t: "kdown", code: "LatencyProbe", key: "", rp: 1, probe: 1 };
    sendInput(o);
    if (o.ct !== undefined) { probeCts.add(o.ct); if (probeCts.size > 200) probeCts.delete(probeCts.values().next().value); }
    setTimeout(tick, ms * (1 + 0.5 * Math.random()));
  };
  log("latency probes every " + ms + " ms");
  setTimeout(tick, ms);
}
// Fallback: when this browser cannot draw the UI (the client failed to load, its WebGL context was lost, or the page
// was told to with ?fallback=SECONDS), the game streams its whole picture, UI included, as in pixel streaming, and the
// page shows the video alone. The UI state stream goes on, so the client can take over again.
let fallbackOn = false;
function sendFallback() {
  const c = inputChannel;
  if (c && c.readyState === "open") c.send(JSON.stringify({ t: "fallback", on: fallbackOn }));
}
function setFallback(on, why) {
  if (fallbackOn === on) return;
  fallbackOn = on;
  stats.fallback = on; stats.fallbackWhy = why; stats.fallbackAt = Math.round(performance.now() - pageT0);
  log("fallback to the whole picture: " + on + " (" + why + ")");
  report("fallback", { on, why });
  sendFallback();
  view = on ? "world" : (params.get("view") || "full");
  applyView();
}
function setupInput(ch) {
  inputChannel = ch;
  ch.onopen = () => { log("input channel open (click the picture to give it keyboard focus)"); if (fallbackOn) sendFallback(); };
  ch.onclose = () => log("input channel closed");
  // timing: the game answers each press with the frame it took effect in ("ack"); the first frame at least that new
  // on screen closes the loop: tap -> game -> video -> screen, in ms on this page's own clock
  ch.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch (_) { return; }
    if (m.t === "ack") tapAck(m);
    else if (m.t === "fc") tapFrameComposed(m);
  };
  if (inputBound) return;
  inputBound = true;
  const el = $("input");
  const send = sendInput = (o) => {
    const c = inputChannel;
    if (!c || c.readyState !== "open") return;
    o.f = stats.lastFrame; o.ct = Math.round(performance.now());
    // delay breakdown for stream-input.jsonl: the shown frame's arrival -> on screen (ms), the network round trip (ms)
    if (stats.shownMs !== undefined) o.vd = stats.shownMs;
    if (rtp.rttMs !== undefined) o.rtt = rtp.rttMs;
    c.send(JSON.stringify(o));
    stats.inputs = (stats.inputs || 0) + 1;
  };
  const pos = (e) => {
    const r = el.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  let lastMove = 0;
  // Two-finger pinch on touch screens = mouse wheel (phones have no wheel; games zoom with it): spreading the fingers
  // zooms in (wheel away from the user), pinching zooms out, one notch per PINCH_PX of change in finger distance.
  // A second finger releases the first finger's press, and nothing else is sent until both fingers are up.
  const touches = new Map(), PINCH_PX = 40;
  let pinch = null;
  const fingerGap = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const fingerMid = () => { const [a, b] = [...touches.values()]; return pos({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }); };
  el.addEventListener("pointerdown", (e) => {
    el.focus();
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointers (automation) cannot be captured */ }
    e.preventDefault();
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) {
        const first = [...touches.keys()].find((id) => id !== e.pointerId), f = touches.get(first);
        if (!pinch) send({ t: "up", b: 0, ...pos({ clientX: f.x, clientY: f.y }) });
        pinch = { gap: fingerGap() };
        return;
      }
      if (pinch || touches.size > 2) return;
    }
    send({ t: "down", b: e.button, ...pos(e) });
  });
  const touchEnd = (e) => {
    if (e.pointerType !== "touch" || !touches.has(e.pointerId)) return false;
    touches.delete(e.pointerId);
    if (pinch) { if (touches.size === 0) pinch = null; return true; }
    return false;
  };
  el.addEventListener("pointerup", (e) => { e.preventDefault(); if (touchEnd(e)) return; send({ t: "up", b: e.button, ...pos(e) }); });
  el.addEventListener("pointercancel", (e) => { if (touchEnd(e)) return; if (e.pointerType === "touch") send({ t: "up", b: 0, ...pos(e) }); });
  el.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch" && touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) {
      if (touches.size !== 2) return;
      const gap = fingerGap();
      while (Math.abs(gap - pinch.gap) >= PINCH_PX) {
        const out = gap < pinch.gap;
        send({ t: "wheel", dy: out ? 1 : -1, ...fingerMid() });
        pinch.gap += out ? -PINCH_PX : PINCH_PX;
      }
      return;
    }
    const now = performance.now();
    if (now - lastMove < 8 && !e.buttons) return;      // hover moves at most ~120 Hz; drags are never thinned
    lastMove = now;
    send({ t: "move", ...pos(e) });
  });
  el.addEventListener("wheel", (e) => { send({ t: "wheel", dy: Math.sign(e.deltaY), ...pos(e) }); e.preventDefault(); }, { passive: false });
  el.addEventListener("contextmenu", (e) => e.preventDefault());
  el.addEventListener("keydown", (e) => { if (!e.repeat) send({ t: "kdown", code: e.code, key: e.key }); e.preventDefault(); });
  el.addEventListener("keyup", (e) => { send({ t: "kup", code: e.code, key: e.key }); e.preventDefault(); });
  setupTouchKeys(send);
}

// On-screen keys for keyboard games on touch devices: the game's "touch" setting (a pad of four key codes for
// up/left/down/right and labelled keys). Shown on coarse-pointer devices, or with ?touch=1 (?touch=0 hides them).
function setupTouchKeys(send) {
  const t = info && info.touch;
  const want = params.get("touch") === "1" || (params.get("touch") !== "0" && matchMedia("(pointer: coarse)").matches);
  if (!t || !want) return;
  const box = $("touchkeys");
  const keyName = (code) => code.startsWith("Key") ? code.slice(3).toLowerCase() : code === "Space" ? " " : code;
  const key = (label, code, cls) => {
    const b = document.createElement("button");
    b.textContent = label; b.className = cls || "";
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      try { b.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointers */ }
      b.classList.add("on");
      send({ t: "kdown", code, key: keyName(code) });
    });
    const up = (e) => {
      e.preventDefault();
      if (!b.classList.contains("on")) return;
      b.classList.remove("on");
      send({ t: "kup", code, key: keyName(code) });
    };
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, up);
    b.addEventListener("contextmenu", (e) => e.preventDefault());
    return b;
  };
  if (t.pad && t.pad.length === 4) {
    const pad = document.createElement("div"); pad.className = "pad";
    const [u, l, d, r] = t.pad;
    pad.append(key("\u25B2", u, "u"), key("\u25C0", l, "l"), key("\u25BC", d, "d"), key("\u25B6", r, "r"));
    box.append(pad);
  }
  const keys = document.createElement("div"); keys.className = "keys";
  for (const k of t.keys || []) keys.append(key(k.label, k.code));
  box.append(keys);
  box.style.display = "flex";
}

// The tag band: 48 blocks; [0]=white, [1]=black, [2..33]=frame number (MSB first), [34..41]=CRC-8 (poly 0x07).
const tagCanvas = document.createElement("canvas");
const tagCtx = tagCanvas.getContext("2d", { willReadFrequently: true });
function crc8(bytes) {
  let c = 0;
  for (const b of bytes) { c ^= b; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; }
  return c;
}
const fullVideo = { w: 0, h: 0 };   // the largest video size seen (the game's full resolution)
function readTag(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || vh <= BAND) return null;
  if (vw >= fullVideo.w && vh >= fullVideo.h) { fullVideo.w = vw; fullVideo.h = vh; }
  // a video sent at reduced resolution has a proportionally thinner tag band
  const band = fullVideo.h ? Math.max(2, Math.round(BAND * vh / fullVideo.h)) : BAND;
  tagCanvas.width = vw; tagCanvas.height = band;
  tagCtx.drawImage(video, 0, vh - band, vw, band, 0, 0, vw, band);
  const px = tagCtx.getImageData(0, 0, vw, band).data;
  return decodeTag(vw, band, (x, y) => { const o = (y * vw + x) * 4; return (px[o] + px[o + 1] + px[o + 2]) / 3; });
}

// Asynchronous tag read (default where WebCodecs exists; ?tagread=sync for the old path): the synchronous read above
// waits on the main thread until the GPU has finished all queued work, the UI client's WebGL frame included (about
// 48 ms per frame with the Unchained client on the Linux viewer, which capped UISplit at 13-15 shown frames per second).
// Here the frame the callback announced is wrapped in a VideoFrame, only the tag rows are copied out (a promise), and
// that same VideoFrame is what the frame listeners draw (held frame, reference frames), so pairing stays exact even
// though the <video> element may have moved on by the time the copy finishes.
async function readTagAsync(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || vh <= BAND) return null;
  return readTagOfFrame(new VideoFrame(video));
}
// the tag of a VideoFrame (closed here on error; on success the caller owns it: { tag, frame })
async function readTagOfFrame(vf) {
  try {
    if (!vf.format) throw new Error("frame format not readable");
    const r = vf.visibleRect;
    if (r.width >= fullVideo.w && r.height >= fullVideo.h) { fullVideo.w = r.width; fullVideo.h = r.height; }
    let band = fullVideo.h ? Math.max(2, Math.round(BAND * r.height / fullVideo.h)) : BAND;
    band += band & 1;                                     // 4:2:0 frames: the copied rows start and end on even rows
    const rect = { x: r.x, y: r.y + r.height - band, width: r.width, height: band };
    const buf = new Uint8Array(vf.allocationSize({ rect }));
    const layout = await vf.copyTo(buf, { rect });
    const { offset, stride } = layout[0];                 // YUV formats: plane 0 is luma; RGB formats: 4 bytes per pixel
    const lum = /^(RGB|BGR)/.test(vf.format)
      ? (x, y) => { const o = offset + y * stride + x * 4; return (buf[o] + buf[o + 1] + buf[o + 2]) / 3; }
      : (x, y) => buf[offset + y * stride + x];
    return { tag: decodeTag(r.width, band, lum), frame: vf };
  } catch (e) { vf.close(); throw e; }
}

function decodeTag(vw, band, lum) {
  const bit = (i) => lum(Math.floor((i + 0.5) * vw / 48), band >> 1) > 128 ? 1 : 0;
  if (bit(0) !== 1 || bit(1) !== 0) return null;
  let f = 0; for (let i = 0; i < 32; i++) f = (f * 2) + bit(2 + i);
  let crc = 0; for (let i = 0; i < 8; i++) crc = (crc << 1) | bit(34 + i);
  let d = 0; for (let i = 0; i < 6; i++) d = (d << 1) | bit(42 + i);
  const bytes = [(f >>> 24) & 255, (f >>> 16) & 255, (f >>> 8) & 255, f & 255];
  // current tags: blocks 42-47 = how many frames back this frame's UI state is (63: unknown), inside the CRC
  if (crc8(bytes.concat([d])) === crc) return { f, d };
  return crc8(bytes) === crc ? { f, d: null } : null;   // an earlier game copy: frame number only
}


// ?prof=1: once a second, where the page's time goes (page-events.jsonl, kind "prof"): animation frames, video frame
// callbacks, the frame-tag read and the held-frame copy (ms per second), long tasks, decoded/dropped video frames
const prof = { tagMs: 0, callbacks: 0, holdMs: 0, holds: 0, raf: 0, rafMaxGap: 0, longMs: 0, longs: 0, tagLagMs: 0, tagReads: 0, upMs: 0, ups: 0, upSkips: 0, planeMs: 0, planeCopies: 0 };
if (params.get("prof")) {
  let lastRaf = performance.now();
  const tick = () => { const n = performance.now(); prof.rafMaxGap = Math.max(prof.rafMaxGap, n - lastRaf); lastRaf = n; prof.raf++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { prof.longs++; prof.longMs += e.duration; } }).observe({ entryTypes: ["longtask"] }); } catch (_) { /* unsupported */ }
  let q0 = null, t0 = performance.now();
  setInterval(() => {
    const v = $("video"), q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null, n = performance.now(), s = (n - t0) / 1000;
    const r = (x) => Math.round(x * 10) / 10;
    const out = { rafFps: r(prof.raf / s), rafMaxGapMs: Math.round(prof.rafMaxGap), callbacksPerS: r(prof.callbacks / s), tagMsPerS: r(prof.tagMs / s),
                  holdsPerS: r(prof.holds / s), holdMsPerS: r(prof.holdMs / s), longTasks: prof.longs, longMsPerS: r(prof.longMs / s),
                  videoOpacity: v.style.opacity, hidden: document.hidden, tagRead: asyncTag ? "async" : "sync",
                  tagLagMs: prof.tagReads ? r(prof.tagLagMs / prof.tagReads) : null, tagQueueSkipped: stats.tagQueueSkipped || 0,
                  uploadPath: stats.uploadPath || null, uploadsPerS: r(prof.ups / s), uploadMsPerS: r(prof.upMs / s), uploadSkipsPerS: r(prof.upSkips / s),
                  planeCopiesPerS: r(prof.planeCopies / s), planeCopyMsPerS: r(prof.planeMs / s),
                  upQueryMsPerS: r(upT.query / s), upTexMsPerS: r(upT.tex / s), upDrawMsPerS: r(upT.draw / s), upRestoreMsPerS: r(upT.restore / s) };
    if (q && q0) { out.decodedPerS = r((q.totalVideoFrames - q0.totalVideoFrames) / s); out.droppedPerS = r((q.droppedVideoFrames - q0.droppedVideoFrames) / s); }
    q0 = q && { totalVideoFrames: q.totalVideoFrames, droppedVideoFrames: q.droppedVideoFrames }; t0 = n;
    for (const k of Object.keys(prof)) prof[k] = 0;
    for (const k of Object.keys(upT)) upT[k] = 0;
    if (qProf) { report("qprof", Object.fromEntries(Object.entries(upQ).map(([k, v]) => [k, Math.round(v * 10 / s) / 10]))); for (const k of Object.keys(upQ)) upQ[k] = 0; }
    report("prof", out);
  }, 1000);
}
if (params.get("vidopacity")) setInterval(() => { $("video").style.opacity = params.get("vidopacity"); }, 500);   // profiling: the hidden <video>'s opacity

function watchFrames() {
  const v = $("video");
  let viaVideo = false, lastSeen = -1;
  const process = (tag, meta, src) => {
    const f = tag ? tag.f : null;
    if (f !== null && f === lastSeen) return;          // rAF fallback: the same video frame is still shown
    stats.videoFrames++;
    if (f === null) { stats.tagBad++; return; }
    stats.tagOk++;
    if (stats.lastFrame >= 0 && f !== stats.lastFrame + 1) stats.frameGaps++;   // the game renders faster than the stream
    stats.lastFrame = lastSeen = f;
    if (meta && meta.receiveTime && meta.presentationTime) stats.shownMs = Math.round(meta.presentationTime - meta.receiveTime);
    frameSrc = src;
    try { for (const fn of frameListeners) fn(f, meta, tag.d); } finally { frameSrc = null; }
  };
  let chain = Promise.resolve(), inflight = 0;
  const handle = (meta) => {
    if (asyncTag && meta) {                             // video frame callback: read the tag off the main thread
      if (inflight >= 3) { stats.tagQueueSkipped = (stats.tagQueueSkipped || 0) + 1; return; }
      inflight++;
      const tp = performance.now();
      const p = readTagAsync(v);
      prof.tagMs += performance.now() - tp; prof.callbacks++;
      chain = chain.then(() => p).then((res) => {         // in callback order
        if (!res) return;
        prof.tagLagMs += performance.now() - tp; prof.tagReads++;
        try { process(res.tag, meta, res.frame); } finally { res.frame.close(); }
      }, (e) => {
        if (asyncTag) { asyncTag = false; log("asynchronous tag read off (" + e.message + "): reading synchronously"); }
      }).finally(() => { inflight--; });
      return;
    }
    const tp = performance.now();
    const tag = readTag(v);
    prof.tagMs += performance.now() - tp; prof.callbacks++;
    process(tag, meta, v);
  };
  if (trackSource()) {
    let reading = null;
    trackFrames = (track) => {
      if (reading === track) return;
      reading = track;
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      log("frame source: video track (MediaStreamTrackProcessor)");
      stats.frameSource = "track";
      (async () => {
        for (;;) {
          const { value: vf, done } = await reader.read();
          if (done || reading !== track) { if (vf) vf.close(); break; }
          if (!stats.vfFormat) { stats.vfFormat = String(vf.format); log("frame source: VideoFrame format " + vf.format + " " + vf.codedWidth + "x" + vf.codedHeight); }
          const tp = performance.now();
          let res = null;
          try { res = await readTagOfFrame(vf); } catch (e) { stats.tagBad++; continue; }
          prof.callbacks++; prof.tagLagMs += performance.now() - tp; prof.tagReads++;
          let pl = null;
          if (yuvUpload && res.tag) {
            const tc = performance.now();
            try { pl = await copyPlanes(vf); if (pl) planesOf.set(vf, pl); } catch (e) { if (!stats.yuvCopyErr) { stats.yuvCopyErr = e.message; log("yuv upload: plane copy failed (" + e.message + ")"); } }
            prof.planeMs += performance.now() - tc; prof.planeCopies++;
          }
          try { process(res.tag, null, res.frame); } finally { res.frame.close(); if (pl && !pl.held) releasePlanes(pl); }
        }
      })().catch((e) => log("frame source: " + e.message));
    };
    if (videoTrack) trackFrames(videoTrack);
    return;
  }
  if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
    const onFrame = (now, meta) => { viaVideo = true; handle(meta); v.requestVideoFrameCallback(onFrame); };
    v.requestVideoFrameCallback(onFrame);
  }
  setTimeout(() => {
    if (viaVideo) { log("frame clock: requestVideoFrameCallback"); return; }
    log("frame clock: requestAnimationFrame (video frame callbacks unavailable)");
    const tick = () => { handle(); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }, 1000);
}

// ------------------------------------------------------------------------------------------ panel
let pcRef = null, lastBytes = 0, lastT = 0, rtp = {};
// every second while connected: what the network did (for page-events.jsonl; deltas over the interval)
let netPrev = null;
setInterval(async () => {
  if (!pcRef || !["connected", "completed"].includes(pcRef.iceConnectionState)) return;
  try {
    const rep = await pcRef.getStats();
    let v = null, pair = null, dc = 0;
    rep.forEach((s) => {
      if (s.type === "inbound-rtp" && s.kind === "video") v = s;
      if (s.type === "transport" && s.selectedCandidatePairId) pair = rep.get(s.selectedCandidatePairId);
      if (s.type === "data-channel" && s.label === "ui") dc = s.bytesReceived || 0;
    });
    if (!v) return;
    const now = { t: performance.now(), bytes: v.bytesReceived, frames: v.framesDecoded, dropped: v.framesDropped || 0, lost: v.packetsLost || 0,
                  recv: v.packetsReceived || 0, freezes: v.freezeCount || 0, jbDelay: v.jitterBufferDelay || 0, jbCount: v.jitterBufferEmittedCount || 0, dc };
    if (netPrev) {
      const dt = (now.t - netPrev.t) / 1000, d = (k) => now[k] - netPrev[k];
      report("net", { kbps: Math.round(d("bytes") * 8 / dt / 1000), fps: Math.round(d("frames") / dt), dropped: d("dropped"),
                      // packetsLost goes down again when late or retransmitted packets arrive: a second's loss is never negative
                      lossPct: d("recv") + Math.max(0, d("lost")) > 0 ? +(100 * Math.max(0, d("lost")) / (d("recv") + Math.max(0, d("lost")))).toFixed(1) : 0,
                      jitterMs: Math.round((v.jitter || 0) * 1000), bufferMs: d("jbCount") > 0 ? Math.round(1000 * d("jbDelay") / d("jbCount")) : null,
                      freezes: d("freezes"), rttMs: pair && pair.currentRoundTripTime !== undefined ? Math.round(pair.currentRoundTripTime * 1000) : null,
                      uiKbps: Math.round(d("dc") * 8 / dt / 1000), uiLagFrames: stats.uiLagFrames, uiQueued: stateQueue.length,
                      // exact pairing: frames shown with their own UI state / skipped while their state was on its way
                      uiExact: (stats.uiExactFrames || 0) - (netPrev.uiExact || 0), uiWaitSkipped: (stats.uiWaitSkipped || 0) - (netPrev.uiWait || 0) });
    }
    now.uiExact = stats.uiExactFrames || 0; now.uiWait = stats.uiWaitSkipped || 0;
    netPrev = now;
  } catch (_) { /* stats unavailable */ }
}, 1000);

async function refreshPanel() {
  if (pcRef) {
    const rep = await pcRef.getStats();
    // the network path in use: host = same network, srflx = public addresses (STUN), relay = through TURN
    rep.forEach((s) => {
      if (s.type === "transport" && s.selectedCandidatePairId) {
        const pair = rep.get(s.selectedCandidatePairId), lc = pair && rep.get(pair.localCandidateId), rc = pair && rep.get(pair.remoteCandidateId);
        if (pair) rtp.path = (lc ? lc.candidateType + "/" + (lc.protocol || "") : "?") + " -> " + (rc ? rc.candidateType : "?");
        if (pair && pair.currentRoundTripTime !== undefined) rtp.rttMs = Math.round(pair.currentRoundTripTime * 1000);
      }
    });
    rep.forEach((s) => {
      if (s.type === "inbound-rtp" && s.kind === "video") {
        const t = s.timestamp, kbps = lastT ? ((s.bytesReceived - lastBytes) * 8) / (t - lastT) : 0;
        lastBytes = s.bytesReceived; lastT = t;
        rtp = { path: rtp.path, rttMs: rtp.rttMs, kbps: Math.round(kbps), fps: s.framesPerSecond || 0, decoder: s.decoderImplementation || "",
                jitterMs: s.jitterBufferEmittedCount ? Math.round(1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount) : 0,
                dropped: s.framesDropped || 0, codec: s.codecId || "" };
      }
    });
  }
  const tagTotal = stats.tagOk + stats.tagBad;
  const rows = [
    ["mode", params.get("mode") || "live"], ["network path", rtp.path || "-"], ["round trip ms", rtp.rttMs ?? "-"],
    ["video frames", stats.videoFrames],
    ["tag read", tagTotal ? (100 * stats.tagOk / tagTotal).toFixed(2) + "% (" + stats.tagBad + " bad)" : "-"],
    ["game frame", stats.lastFrame], ["frame gaps", stats.frameGaps],
    ["video kbps", rtp.kbps ?? "-"], ["video fps", rtp.fps ?? "-"], ["jitter buffer ms", rtp.jitterMs ?? "-"],
    ["dropped", rtp.dropped ?? "-"], ["decoder", rtp.decoder || "-"],
    ["inputs sent", stats.inputs || 0], ["sync", syncMode], ["UI messages", stats.uiMessages || 0], ["UI keyframes", stats.uiKeyframes || 0], ["UI pushed", stats.pushed], ["UI applied", stats.applied],
    ["UI state lag (frames)", stats.uiLagFrames ?? "-"], ["video older than UI", stats.uiAhead || 0],
  ];
  $("panel").innerHTML = rows.map(([k, v]) => "<div>" + k + ": <b>" + v + "</b></div>").join("");
}

// ------------------------------------------------------------------------------------------ start
// ------------------------------------------------------------------------------------------ benchmark
// Per shown video frame: its game frame, the UI state frame pushed for it and (with requestVideoFrameCallback) the
// time it is expected on screen; per applied UI state: when the client applied it. Plus WebRTC receiver stats.
const bench = { on: false, frames: [], applied: [], rtp: [], t0: 0 };

onVideoFrame((f, meta) => {
  if (!bench.on || stats.frameSource === "track") return;   // track source: counted where the client draws (upload)
  bench.frames.push({ t: performance.now(), f, ui: pushedFrame, show: meta ? meta.expectedDisplayTime : null });
});

async function sampleRtp() {
  if (!pcRef) return;
  const rep = await pcRef.getStats();
  const o = { t: performance.now() };
  const codecs = new Map();
  rep.forEach((s) => { if (s.type === "codec") codecs.set(s.id, s.mimeType); });
  rep.forEach((s) => {
    if (s.type === "inbound-rtp" && s.kind === "video")
      Object.assign(o, { bytes: s.bytesReceived, decoded: s.framesDecoded, dropped: s.framesDropped, decodeTime: s.totalDecodeTime,
                         jbDelay: s.jitterBufferDelay, jbEmitted: s.jitterBufferEmittedCount, freezes: s.freezeCount,
                         decoder: s.decoderImplementation, codec: codecs.get(s.codecId), w: s.frameWidth, h: s.frameHeight });
    if (s.type === "candidate-pair" && s.nominated && s.currentRoundTripTime !== undefined) o.rtt = s.currentRoundTripTime;
  });
  bench.rtp.push(o);
}

// the codec the answer chose (first payload type of the video section); receiver stats do not always report it
function negotiatedCodec() {
  const sdp = pcRef && pcRef.remoteDescription ? pcRef.remoteDescription.sdp : "";
  const m = /^m=video \S+ \S+ (\d+)/m.exec(sdp);
  const r = m && new RegExp("^a=rtpmap:" + m[1] + " ([^/\\s]+)", "m").exec(sdp);
  return r ? "video/" + r[1] : null;
}

function quantile(a, q) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; }
function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }

function summarize(seconds) {
  const fr = bench.frames, ap = bench.applied, r0 = bench.rtp[0] || {}, r1 = bench.rtp[bench.rtp.length - 1] || {};
  const steps = fr.slice(1).map((x, i) => x.f - fr[i].f);
  const lags = fr.filter((x) => x.ui >= 0).map((x) => x.f - x.ui);
  // UI state f applied before video frame f was due on screen (same paint): needs expectedDisplayTime
  const appliedAt = new Map(); for (const a of ap) if (!appliedAt.has(a.src)) appliedAt.set(a.src, a.t);
  const timed = fr.filter((x) => x.show !== null && x.ui === x.f);
  const samePaint = timed.filter((x) => appliedAt.has(x.f) && appliedAt.get(x.f) <= x.show).length;
  const dt = (r1.t - r0.t) / 1000 || seconds;
  const decoded = (r1.decoded || 0) - (r0.decoded || 0);
  return {
    seconds, videoFramesShown: fr.length, shownFps: fr.length / seconds,
    tagDecodeRate: stats.tagOk + stats.tagBad ? stats.tagOk / (stats.tagOk + stats.tagBad) : null,
    gameFrameSteps: { one: steps.filter((x) => x === 1).length, two: steps.filter((x) => x === 2).length, more: steps.filter((x) => x > 2).length },
    exactPairing: { framesShown: (stats.uiExactFrames || 0) - (bench.exact0 || 0), framesSkippedWaitingForUi: (stats.uiWaitSkipped || 0) - (bench.wait0 || 0) },
    lockstep: { framesWithUi: lags.length, exactUiFrame: lags.filter((x) => x === 0).length, lagMax: lags.length ? Math.max(...lags) : null,
                lagP95: quantile(lags, 0.95) },
    samePaint: { checked: timed.length, appliedBeforeDisplay: samePaint },
    uiState: { kBps: ((stats.uiStateChars || 0) - bench.chars0) / seconds / 1000, keyframes: (stats.uiKeyframes || 0) - bench.keys0 },
    uiApplyMs: { mean: mean(ap.map((a) => a.ms)), p95: quantile(ap.map((a) => a.ms), 0.95), applied: ap.length },
    video: { kbps: (((r1.bytes || 0) - (r0.bytes || 0)) * 8) / dt / 1000, decodedFps: decoded / dt,
             decodeMsPerFrame: decoded ? (1000 * ((r1.decodeTime || 0) - (r0.decodeTime || 0))) / decoded : null,
             jitterBufferMs: (r1.jbEmitted - (r0.jbEmitted || 0)) ? (1000 * (r1.jbDelay - (r0.jbDelay || 0))) / (r1.jbEmitted - (r0.jbEmitted || 0)) : null,
             dropped: (r1.dropped || 0) - (r0.dropped || 0), freezes: (r1.freezes || 0) - (r0.freezes || 0),
             codec: negotiatedCodec(), decoder: r1.decoder || null, size: r1.w ? r1.w + "x" + r1.h : null, rttMs: r1.rtt !== undefined ? r1.rtt * 1000 : null },
    frameClock: fr.some((x) => x.show !== null) ? "requestVideoFrameCallback" : "requestAnimationFrame",
    tagRead: asyncTag ? "async" : "sync", tagQueueSkipped: stats.tagQueueSkipped || 0, uploadPath: stats.uploadPath || null,
    webgl: webglRenderer(),
    userAgent: navigator.userAgent,
  };
}

function blackFor(v) {
  const c = document.createElement("canvas");
  c.width = v.videoWidth || 2; c.height = v.videoHeight || 2;
  Object.defineProperties(c, { videoWidth: { get: () => c.width }, videoHeight: { get: () => c.height }, readyState: { value: 4 } });
  return c;
}

// The toolkit's step format ({"click":[x,y]}, {"tap":[x,y]}, {"wheel":[x,y,n]}, {"drag":[x1,y1,x2,y2]}, {"key":"ESCAPE","hold":0.1},
// {"keys":["W","D"],"hold":1}, {"wait":s}; 0..1 coordinates, top-left origin) played through the input channel.
const KEY_CODES = { SPACE: "Space", ENTER: "Enter", RETURN: "Enter", ESCAPE: "Escape", ESC: "Escape", TAB: "Tab", BACKSPACE: "Backspace",
  UP: "ArrowUp", DOWN: "ArrowDown", LEFT: "ArrowLeft", RIGHT: "ArrowRight", SHIFT: "ShiftLeft", CTRL: "ControlLeft", ALT: "AltLeft" };
function keyCode(k) {
  k = String(k).toUpperCase();
  if (KEY_CODES[k]) return KEY_CODES[k];
  if (/^[A-Z]$/.test(k)) return "Key" + k;
  if (/^[0-9]$/.test(k)) return "Digit" + k;
  if (/^F([1-9]|1[0-2])$/.test(k)) return k;
  return k;
}
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
async function playSteps(steps) {
  // {"frame": n}: wait until the viewer shows a game frame at least n frames after the one on screen when the script
  // started (frame-anchored replay: a game that stalls, or video that arrives late, delays the next input instead of
  // letting inputs pile up into one frame, where the game would merge them)
  const base = stats.lastFrame;
  for (const st of steps) {
    if (st.frame !== undefined) {
      while (stats.lastFrame - base < st.frame) await sleep(0.004);
      continue;
    }
    if (st.wait !== undefined) await sleep(st.wait);
    else if (st.click) {
      const [x, y] = st.click;
      sendInput({ t: "move", x, y }); await sleep(0.05);
      sendInput({ t: "down", b: 0, x, y }); await sleep(0.08);
      sendInput({ t: "up", b: 0, x, y });
    } else if (st.tap) {
      // as a touch screen sends it: press and release, no pointer move before
      const [x, y] = st.tap;
      sendInput({ t: "down", b: 0, x, y }); await sleep(0.08);
      sendInput({ t: "up", b: 0, x, y });
    } else if (st.wheel) {
      // {"wheel":[x, y, notches]}: positive = towards the user (zoom out in most games), negative = away (zoom in)
      const [x, y, n] = st.wheel;
      sendInput({ t: "move", x, y }); await sleep(0.05);
      for (let i = 0; i < Math.abs(n); i++) { sendInput({ t: "wheel", dy: Math.sign(n), x, y }); await sleep(0.06); }
    } else if (st.drag) {
      const [x1, y1, x2, y2] = st.drag, n = 12;
      sendInput({ t: "down", b: 0, x: x1, y: y1 });
      for (let i = 1; i <= n; i++) { await sleep(0.03); sendInput({ t: "move", x: x1 + (x2 - x1) * i / n, y: y1 + (y2 - y1) * i / n }); }
      sendInput({ t: "up", b: 0, x: x2, y: y2 });
    } else if (st.ev) {
      // {"ev":{t,x,y,b,dy,code,key}}: a recorded input event sent again as it was (move, down, up, wheel, kdown, kup);
      // a frame-anchored list of these replays a recording edge for edge
      const o = {};
      for (const k of ["t", "x", "y", "b", "dy", "code", "key"]) if (st.ev[k] !== undefined) o[k] = st.ev[k];
      sendInput(o);
      continue;
    } else if (st.kdown || st.kup) {
      // {"kdown":"W"} / {"kup":"W"}: one key edge, so keys can overlap (held W while tapping A) and other inputs are
      // never blocked by a hold; with {"frame":n} before each, every edge lands where it was recorded
      const c = keyCode(st.kdown || st.kup);
      sendInput(st.kdown ? { t: "kdown", code: c, key: c.length === 4 && c.startsWith("Key") ? c[3].toLowerCase() : "" }
                         : { t: "kup", code: c, key: "" });
      continue;
    } else if (st.key || st.keys) {
      const codes = (st.keys || [st.key]).map(keyCode);
      for (const c of codes) sendInput({ t: "kdown", code: c, key: c.length === 4 && c.startsWith("Key") ? c[3].toLowerCase() : "" });
      await sleep(st.hold ?? 0.1);
      for (const c of codes) sendInput({ t: "kup", code: c, key: "" });
    }
    await sleep(0.05);
  }
}

async function runBench(seconds) {
  phase = "bench";
  log("benchmark: warming up 5 s, then measuring " + seconds + " s");
  await new Promise((r) => setTimeout(r, 5000));
  // ?benchAt=<epoch ms, this machine's clock>: start measuring (and the input script) exactly then, e.g. when a network
  // emulator's trace reaches a known point, so every mode sees the same stretch of the trace whatever its load time.
  // summary.benchAtLateMs > 0: the page was not ready by then (the window starts that much later in the trace).
  if (params.get("benchAt")) {
    const wait = +params.get("benchAt") - Date.now();
    bench.lateMs = Math.max(0, Math.round(-wait));
    if (wait > 0) { log("benchmark: waiting " + Math.round(wait) + " ms for benchAt"); await new Promise((r) => setTimeout(r, wait)); }
    else log("benchmark: page ready " + bench.lateMs + " ms after benchAt");
  }
  const script = await (await fetch("/api/script")).json();
  if (script.steps && script.steps.length) { log("benchmark: playing " + script.steps.length + " input steps"); playSteps(script.steps); }
  stats.tagOk = 0; stats.tagBad = 0;
  bench.chars0 = stats.uiStateChars || 0; bench.keys0 = stats.uiKeyframes || 0;
  bench.exact0 = stats.uiExactFrames || 0; bench.wait0 = stats.uiWaitSkipped || 0;
  bench.on = true; bench.t0 = performance.now(); bench.holdUploads = true; bench.paired0 = stats.heldFrames || 0; bench.drawn0 = stats.drawnFrames || 0;
  if (+params.get("probe") > 0) startProbes(+params.get("probe"));
  if (params.get("drop")) {
    bench.drops = params.get("drop").split(",").map((x) => { const [at, len] = x.split(":").map(Number); return { at, for: len }; });
    for (const d of bench.drops)
      setTimeout(() => {
        log("test: network gone for " + d.for + " s");
        d.lostAt = performance.now(); d.netBackAt = d.lostAt + d.for * 1000;
        offlineUntil = d.netBackAt;
        try { pcRef && pcRef.close(); } catch (_) { /* already closed */ }
      }, d.at * 1000);
    // after a reconnect: when video frames and UI states arrive again (the new UI channel starts with a keyframe)
    const watch = setInterval(() => {
      for (const d of bench.drops) {
        if (d.connectedAt === undefined) continue;
        if (d.videoAt === undefined && stats.videoFrames > d.frames0) d.videoAt = performance.now();
        if (d.uiAt === undefined && stats.applied > d.applied0) d.uiAt = performance.now();
      }
      if (!bench.on) clearInterval(watch);
    }, 50);
  }
  await sampleRtp();
  const timer = setInterval(sampleRtp, 1000);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  bench.on = false; clearInterval(timer);
  // track source: paired = drawn (a held frame overwritten before the client drew it was never on screen)
  const pairedFrames = stats.frameSource === "track" ? (stats.drawnFrames || 0) - bench.drawn0 : (stats.heldFrames || 0) - bench.paired0;
  await sampleRtp();
  const summary = summarize(seconds);
  if (bench.lateMs !== undefined) summary.benchAtLateMs = bench.lateMs;
  summary.frameSource = stats.frameSource || "video";
  summary.vfFormat = stats.vfFormat || null;
  summary.yuvCheck = stats.yuvCheck || null;   // ?yuvupload=1: shader vs Chrome conversion of the same frames   // track source: the decoded frames' pixel format (I420/NV12: CPU-side planes)
  // split mode: frames the client actually drew (each paired with its exact UI state); captures hold the display
  if (params.get("ui") !== "0") { summary.pairedFrames = pairedFrames; summary.pairedFps = pairedFrames / seconds; }
  summary.captures = bench.captures || 0; summary.capturePausedMs = Math.round(bench.capturePausedMs || 0);
  // shown frames per second of live display: without the time the display was held for reference captures (a
  // measurement step of split runs; pixel runs never hold)
  summary.shownFpsLive = summary.seconds - summary.capturePausedMs / 1000 > 0 ? summary.videoFramesShown / (summary.seconds - summary.capturePausedMs / 1000) : null;
  // the captured pictures, held during the window, go to the server now (the report waits for them)
  summary.heldUploads = await flushUploads();
  bench.holdUploads = false;
  if (bench.drops) summary.drops = bench.drops.map((d) => ({ at: d.at, offlineS: d.for,
    reconnectMs: d.connectedAt !== undefined ? Math.round(d.connectedAt - d.netBackAt) : null,
    videoBackMs: d.videoAt !== undefined ? Math.round(d.videoAt - d.netBackAt) : null,
    uiBackMs: d.uiAt !== undefined ? Math.round(d.uiAt - d.netBackAt) : null }));
  log("benchmark: " + JSON.stringify(summary));
  await fetch("/api/report", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ summary, frames: bench.frames, applied: bench.applied, rtp: bench.rtp, params: location.search,
                           sdp: pcRef ? { offer: pcRef.localDescription.sdp, answer: pcRef.remoteDescription.sdp } : null }) });
}

// ------------------------------------------------------------------------------------------ remote play
// What a viewer sees, as one image: the world video under the UI canvas (the UI composited with its alpha).
function composite(layers = "all") {
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");
  x.fillStyle = "#000"; x.fillRect(0, 0, W, H);
  const v = $("video");
  if (v.videoWidth && (layers === "world" || !videoInClient)) x.drawImage(v, 0, 0, v.videoWidth, v.videoHeight - BAND, 0, 0, W, H);   // tag band left out
  if (layers === "all") x.drawImage($("unity"), 0, 0, W, H);
  return c;
}

function remotePlay() {
  setInterval(() => {
    composite().toBlob((b) => b && fetch("/api/view", { method: "POST", body: b }).catch(() => {}), "image/jpeg", 0.85);
    composite("world").toBlob((b) => b && fetch("/api/view?layer=world", { method: "POST", body: b }).catch(() => {}), "image/jpeg", 0.85);
  }, 1000);
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await (await fetch("/api/steps")).json();
      if (r.steps && r.steps.length) { log("remote: " + JSON.stringify(r.steps).slice(0, 200)); await playSteps(r.steps); }
    } catch (_) { /* server restarting */ }
    busy = false;
  }, 250);
}

// heartbeat for the server console in headless runs (replay checks, benchmarks): phase, counters, last log lines
let phase = "start";
function heartbeat() {
  if (!params.get("capture") && !params.get("bench") && !params.get("remote")) return;
  setInterval(() => fetch("/api/progress", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phase, pushed: stats.pushed, applied: stats.applied, captured: captures.length, errors: recentErrors,
                           canvas: (() => { const c = $("unity"); return c.width + "x" + c.height + " css " + c.style.width + "x" + c.style.height; })(),
                           tail: $("log").textContent.trim().split("\n").slice(-3) }) }).catch(() => {}), 10000);
}

// ------------------------------------------------------------------------------------------ launcher
// A page opened without ?game= on a paired phone asks the paired machine's host agent (`stream host`, see
// python/host.py) which games it offers, starts one there and then opens it like a normal phone link. The pairing
// link (?agent=&akey=&signal=) is kept in this browser; every request is signed with the key.
const PAIR_KEY = "uiclient-agent";
function storedPairing() {
  try { const v = JSON.parse(localStorage.getItem(PAIR_KEY) || "null"); return v && v.agent && v.akey && v.signal ? v : null; }
  catch (_) { return null; }
}
async function launcherWanted() {
  if (params.get("game")) return false;
  if (params.get("agent") && params.get("akey") && params.get("signal")) {
    try { localStorage.setItem(PAIR_KEY, JSON.stringify({ agent: params.get("agent"), akey: params.get("akey"), signal: params.get("signal") })); }
    catch (_) { /* private mode: paired for this visit only */ }
    return true;
  }
  if (!storedPairing()) return false;
  try { const r = await fetch("/api/info"); if (r.ok) return false; } catch (_) { /* static hosting */ }
  return true;
}
async function runLauncher() {
  const pair = storedPairing() || { agent: params.get("agent"), akey: params.get("akey"), signal: params.get("signal") };
  history.replaceState(null, "", location.pathname);   // the key does not stay in the address bar or history
  const box = document.createElement("div");
  box.id = "launcher";
  box.innerHTML = '<h2>Play on your PC</h2><p id="l-state">Looking for your PC...</p><div id="l-games"></div>' +
                  '<div id="l-run"></div><p id="l-note"></p><button id="l-forget" class="l-link">Forget this PC</button>';
  document.body.prepend(box);
  $("wrap").style.display = "none";
  const agentTo = "agent-" + pair.agent;
  let ws = null, want = null, last = null, answered = false;
  const send = async (type, game) => {
    const ts = Date.now();
    const mac = await hmacHex(pair.akey, [type, pageId, ts, game || ""].join("|"));
    const text = JSON.stringify({ app: APP, v: 1, from: pageId, to: agentTo, type, ts, game: game || undefined, mac });
    if (ws && ws.readyState === 1) ws.send(text);
  };
  const open = (st) => {
    const q = new URLSearchParams({ game: st.game, code: st.code, key: pair.akey, signal: pair.signal });
    location.href = location.pathname + "?" + q.toString();
  };
  const render = (st) => {
    last = st;
    $("l-note").textContent = st.error || "";
    if (!st.games) return;
    $("l-state").textContent = st.state === "starting" ? "Starting " + st.game + " on your PC (about half a minute)..." :
                               st.state === "running" ? st.game + " is running on your PC." : "Choose a game:";
    const games = $("l-games");
    games.innerHTML = "";
    for (const g of st.games) {
      const b = document.createElement("button");
      b.textContent = g;
      b.disabled = st.state === "starting";
      b.onclick = () => { want = g; $("l-state").textContent = "Asking your PC to start " + g + "..."; send("launch", g); };
      games.appendChild(b);
    }
    const run = $("l-run");
    run.innerHTML = "";
    if (st.state === "running") {
      const join = document.createElement("button"); join.textContent = "Play " + st.game; join.onclick = () => open(st);
      const stop = document.createElement("button"); stop.textContent = "Stop it"; stop.className = "l-link";
      stop.onclick = () => { $("l-state").textContent = "Stopping " + st.game + "..."; send("stop"); };
      run.append(join, stop);
      if (want === st.game) open(st);   // the game this page asked for is up
    }
  };
  $("l-forget").onclick = () => { try { localStorage.removeItem(PAIR_KEY); } catch (_) { } location.href = location.pathname; };
  const connect = () => {
    ws = new WebSocket(pair.signal);
    ws.onopen = () => send("ahello");
    ws.onmessage = async (e) => {
      let m;
      try { m = JSON.parse(typeof e.data === "string" ? e.data : await e.data.text()); } catch (_) { return; }
      if (!m || m.app !== APP || m.to !== pageId || m.from !== agentTo || m.type !== "agent") return;
      answered = true;
      render(m);
    };
    ws.onclose = () => setTimeout(connect, 2000);
  };
  connect();
  // the relay (a sleeping free server) or the PC may take a while; keep asking until the agent answers
  for (let i = 0; !answered; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    if (answered) break;
    send("ahello");
    if (i === 20) $("l-state").textContent = "Your PC does not answer: is it on, and is the host agent running (uiclient.py stream host)? Still trying...";
  }
  setInterval(() => { if (last && last.state === "starting") send("ahello"); }, 5000);
}

// Captured pictures are held in the page while the measured window runs and sent to the server only after it (before
// the report): uploads through the emulated link would compete with the stream being measured (a 2-4 MB PNG a second
// on the same uplink / downlink as the video and its congestion-control feedback). ?refupload=live sends them at once.
const heldUploads = [], pendingBlobs = new Set();
function uploadFrame(f, kind, blob) {
  const url = "/api/frame?f=" + f + "&kind=" + kind;
  if (bench.holdUploads && params.get("refupload") !== "live") { heldUploads.push([url, blob]); bench.heldBytes = (bench.heldBytes || 0) + blob.size; }
  else fetch(url, { method: "POST", body: blob }).catch(() => {});
}
// PNG encoding of the captures. Chrome's canvas.toBlob encodes on the main thread (in idle slices): about 2 MP per
// capture, up to three per sample, which took the page's frame loop from 60 to ~52 fps during benchmarks and lowered
// the shown frame rate it measures. Instead the canvas is snapshotted as an ImageBitmap (taken at the call, so the
// content is exactly the captured frame) and encoded by a worker on its own OffscreenCanvas. ?pngworker=0: old path.
let pngWorker = null, pngJobs = new Map(), pngSeq = 0;
function pngWorkerOf() {
  if (pngWorker !== null) return pngWorker;
  pngWorker = false;
  if (params.get("pngworker") === "0" || typeof OffscreenCanvas === "undefined" || typeof Worker === "undefined") return pngWorker;
  try {
    const src = "onmessage = async (e) => { const { id, bmp } = e.data; try {" +
      " const c = new OffscreenCanvas(bmp.width, bmp.height), x = c.getContext('2d'); x.drawImage(bmp, 0, 0); bmp.close();" +
      " postMessage({ id, blob: await c.convertToBlob({ type: 'image/png' }) }); } catch (err) { postMessage({ id, error: String(err) }); } };";
    pngWorker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    pngWorker.onmessage = (e) => { const j = pngJobs.get(e.data.id); if (j) { pngJobs.delete(e.data.id); j(e.data); } };
    log("capture PNGs encoded in a worker");
  } catch (e) { pngWorker = false; log("PNG worker unavailable (" + e.message + "): encoding on the page"); }
  return pngWorker;
}
function pngOf(canvas, f, kind) {   // the flush waits for every pending one
  const w = pngWorkerOf();
  const p = !w ? new Promise((r) => canvas.toBlob((b) => { if (b) uploadFrame(f, kind, b); r(); }, "image/png"))
    : createImageBitmap(canvas, { premultiplyAlpha: "none", colorSpaceConversion: "none" }).then((bmp) => new Promise((r) => {
        const id = ++pngSeq;
        pngJobs.set(id, (d) => { if (d.blob) uploadFrame(f, kind, d.blob); else log("PNG worker: " + d.error); r(); });
        w.postMessage({ id, bmp }, [bmp]);
      }));
  pendingBlobs.add(p); p.finally(() => pendingBlobs.delete(p));
  return p;
}
async function flushUploads() {
  await Promise.all([...pendingBlobs]);
  const t = performance.now(), n = heldUploads.length;
  for (const [url, b] of heldUploads.splice(0)) await fetch(url, { method: "POST", body: b }).catch(() => {});
  return { frames: n, mb: Math.round((bench.heldBytes || 0) / 1e5) / 10, seconds: Math.round((performance.now() - t) / 100) / 10 };
}

// ?refs=N (stream bench --refs): every N frames the received frame is captured, to compare with the frame the game sent.
// Pixel mode (?ui=0): the whole received frame ("full"; every 10th time also the picture shown, for figures).
// Split mode: the picture as shown ("shown": received world under the client's UI), then the client's UI alone over a
// black and over a white world ("uionly", "uiwhite"). Every blend the client does is affine in the world behind it, so
// the two give the UI's colour and coverage per pixel: the analysis composes the same UI over the game's own lossless
// world frame (ref/f<N>.png) offline (shownref_offline.py), with no download during the run. ?refcheck=1 also does the
// old in-run composition (downloads the reference frame: for validating the offline one, not for measurements).
// The display is held while a capture is in progress; the time is reported (summary.capturePausedMs).
function sendRefs(n) {
  const c = document.createElement("canvas"), x = c.getContext("2d");
  let sent = 0;
  const post = (kind, f, src, w, h) => {
    c.width = w; c.height = h;
    x.drawImage(src, 0, 0, w, h, 0, 0, w, h);
    return pngOf(c, f, kind);
  };
  const frames2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const snap = (kind, f) => {
    const s = composite(), c2 = document.createElement("canvas"); c2.width = s.width; c2.height = s.height;
    c2.getContext("2d").drawImage(s, 0, 0);
    return pngOf(c2, f, kind);
  };
  const fill = (color) => { heldCanvas(); heldFrame.ctx.fillStyle = color; heldFrame.ctx.fillRect(0, 0, heldFrame.width, heldFrame.height - BAND); };   // the tag band rows stay
  // ?refwin=K (game: -uionlyStreamRefWindow K): the game saves the K frames from each N-th on; the first of them shown
  // here is captured, once per window
  const win = Math.max(1, +params.get("refwin") || 1);
  let lastWindow = -1;
  onVideoFrame(async (f) => {
    if (f % n >= win || Math.floor(f / n) === lastWindow || !bench.on || pairingPaused) return;
    const v = frameSrc || $("video");
    if (params.get("ui") === "0") {
      lastWindow = Math.floor(f / n);
      post("full", f, v, srcW(v), srcH(v) - BAND);
      if (sent++ % 10 === 0) { await frames2(); snap("shown", f); }   // figures
      return;
    }
    if (!heldFrame || heldFrame.frame !== f) return;
    lastWindow = Math.floor(f / n);
    if (params.get("refsworld") === "1") post("world", f, heldCanvas(), heldFrame.width, heldFrame.height - BAND);
    pairingPaused = true;
    const tp = performance.now();
    try {
      await frames2();
      snap("shown", f);
      if (params.get("refcheck") !== "1") {
        fill("#000"); await frames2(); snap("uionly", f);
        fill("#fff"); await frames2(); snap("uiwhite", f);
        return;
      }
      fill("#000"); await frames2(); snap("uionly", f);
      fill("#fff"); await frames2(); snap("uiwhite", f);
      let img = null;
      // the game writes the frame in the background (GPU read-back, PNG): wait for it, up to 6 s
      for (let i = 0; i < 120 && !img; i++) {
        const r = await fetch("/api/ref?f=" + f, { cache: "no-store" }).catch(() => null);
        if (r && r.ok) img = await createImageBitmap(await r.blob());
        else await new Promise((res) => setTimeout(res, 50));
      }
      if (!img) log("reference frame " + f + " not available");
      if (img) {
        heldCanvas().ctx.drawImage(img, 0, 0, img.width, img.height, 0, 0, img.width, img.height);   // the tag band rows stay
        await frames2();
        snap("shownref", f);
      }
    } finally {
      pairingPaused = false;
      bench.capturePausedMs = (bench.capturePausedMs || 0) + (performance.now() - tp); bench.captures = (bench.captures || 0) + 1;
    }
  });
}

(async function main() {
  if (await launcherWanted()) { await runLauncher(); return; }
  heartbeat();
  info = await loadInfo();
  report("page-load", { ua: navigator.userAgent.slice(0, 200), deviceMemoryGB: navigator.deviceMemory,
                        screen: screen.width + "x" + screen.height + "@" + devicePixelRatio });
  W = info.width; H = info.height; BAND = info.band || 16;
  // live: start the client at the game's actual resolution (games may change it from their saved settings);
  // resizing the client's drawing buffer later does not work in every project (linear color space)
  if ((params.get("mode") || (info.replay ? "replay" : "live")) === "live") {
    if (info.static) {
      // no server behind the page: the game machine tells its screen size through the relay
      try { const here = await findGame(); if (here.screen && here.screen[0] > 0) { W = here.screen[0]; H = here.screen[1]; } }
      catch (e) { log("game: " + e.message); }
    } else {
      try {
        const st = await (await fetch("/api/status")).json();
        if (st.screen && st.screen[0] > 0) { W = st.screen[0]; H = st.screen[1]; }
      } catch (_) { /* the game is not up yet: the configured size */ }
    }
  }
  layout();
  setInterval(refreshPanel, 1000);
  const mode = params.get("mode") || (info.replay ? "replay" : "live");
  const ui = params.get("ui") !== "0";
  if (mode === "replay") {
    setStatus("");
    $("video").style.display = "none";
    await startClient();
    await new Promise((r) => setTimeout(r, 500));
    await runReplay();
    return;
  }
  videoInClient = ui && params.get("compose") !== "page";   // ?compose=page: browser layers a transparent canvas instead
  setStatus("Loading the game client...");
  startVideo();
  if (ui) await startClient();
  while (!pcRef) await new Promise((r) => setTimeout(r, 200));   // benchmarks and remote play need the stream
  if (params.get("refs")) sendRefs(+params.get("refs"));
  if (params.get("bench")) await runBench(+params.get("bench"));
  if (params.get("remote") === "1") { phase = "remote"; remotePlay(); }
})().catch((e) => log("error: " + (e && e.stack || e)));
