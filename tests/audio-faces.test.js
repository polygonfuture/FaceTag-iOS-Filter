// Headless checks for clip audio and face-group backfill.
//   node tests/audio-faces.test.js [path\to\chrome.exe]
// Serves the app folder over http with a small stub layer injected ahead of the app script,
// drives headless Chrome over its debugging port, and fails on the Version 26 code for:
//   A. a microphone track that has ended is replaced before the next clip (MIC LOST)
//   B. a clip started while the AudioContext is not running takes the raw mic track
//   C. closing Clips during the face backfill does not mark the remaining clips as tried
//   D. Forget face data stops a backfill still in flight, and turns the setting off at once
//   E. turning face groups back on after Forget sorts the clips again
//   F. deleting a clip during a backfill leaves no row for it and still sorts the rest
"use strict";
var http = require("http"), fs = require("fs"), path = require("path"), os = require("os");
var child = require("child_process");

var ROOT = path.join(__dirname, "..");
var CHROME = process.argv[2] || "C:/Program Files/Google/Chrome/Application/chrome.exe";
var PORT = 8731, CDP_PORT = 9333;

// Runs before the app script. Sets the settings the tests need, and records what the app asks for.
var HARNESS = `<script>
(function () {
  var t = window.__t = { audioCalls: 0, mics: [], recStreams: [], ctx: null, notes: [] };
  try {
    localStorage.setItem("facetag.recordClips", "manual");
    localStorage.setItem("facetag.faceGroups", "1");
  } catch (e) {}
  var gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = function (c) {
    var audio = c && c.audio;
    if (audio) t.audioCalls++;
    return gum(c).then(function (s) { if (audio) t.mics.push(s); return s; });
  };
  var MR = window.MediaRecorder;
  window.MediaRecorder = function (stream, opts) { t.recStreams.push(stream); return new MR(stream, opts); };
  window.MediaRecorder.isTypeSupported = MR.isTypeSupported.bind(MR);
  var AC = window.AudioContext;
  window.AudioContext = function (o) { var c = new AC(o); t.ctx = c; return c; };
  window.AudioContext.prototype = AC.prototype;
  window.confirm = function () { return true; };
})();
</script>`;

var MIME = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".json": "application/json" };
function serve() {
  return new Promise(function (res) {
    var srv = http.createServer(function (req, rsp) {
      var p = decodeURIComponent(req.url.split("?")[0]);
      if (p === "/") p = "/Index.html";
      var file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { rsp.writeHead(404); return rsp.end(); }
      var ext = path.extname(file).toLowerCase();
      rsp.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      if (p === "/Index.html") {
        var html = fs.readFileSync(file, "utf8").replace("<head>", "<head>" + HARNESS);
        return rsp.end(html);
      }
      fs.createReadStream(file).pipe(rsp);
    });
    srv.listen(PORT, "127.0.0.1", function () { res(srv); });
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function launchChrome(url) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "facetag-test-"));
  var args = ["--headless=new", "--mute-audio", "--no-first-run", "--disable-gpu-sandbox",
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    "--remote-debugging-port=" + CDP_PORT, "--user-data-dir=" + dir, "--window-size=1024,768", url];
  var proc = child.spawn(CHROME, args, { stdio: "ignore" });
  return { proc: proc, dir: dir };
}

function cdpConnect() {
  var tries = 0;
  return new Promise(function (res, rej) {
    (function poll() {
      http.get("http://127.0.0.1:" + CDP_PORT + "/json", function (r) {
        var body = ""; r.on("data", function (d) { body += d; });
        r.on("end", function () {
          var page = JSON.parse(body).filter(function (x) { return x.type === "page"; })[0];
          if (!page) return retry();
          var ws = new WebSocket(page.webSocketDebuggerUrl), id = 0, pending = {};
          ws.onmessage = function (ev) { var m = JSON.parse(ev.data); if (pending[m.id]) { pending[m.id](m); delete pending[m.id]; } };
          ws.onopen = function () {
            res(function evaluate(expr) {
              return new Promise(function (ok, bad) {
                var n = ++id;
                pending[n] = function (m) {
                  if (m.error) return bad(new Error(m.error.message));
                  var r = m.result;
                  if (r.exceptionDetails) return bad(new Error("page threw: " + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text)));
                  ok(r.result.value);
                };
                ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } }));
              });
            });
          };
          ws.onerror = function (e) { rej(new Error("websocket failed")); };
        });
      }).on("error", retry);
      function retry() { if (++tries > 50) return rej(new Error("Chrome did not open its debugging port")); setTimeout(poll, 200); }
    })();
  });
}

// Polls an expression until it is truthy.
function waitFor(ev, expr, what, ms) {
  var until = Date.now() + (ms || 30000);
  return (function loop() {
    return ev(expr).then(function (v) {
      if (v) return v;
      if (Date.now() > until) throw new Error("timed out waiting for " + what);
      return sleep(250).then(loop);
    });
  })();
}

// The seeded clip rows: a face thumbnail (a plain grey square is enough for the fingerprint
// pipeline, which runs on any picture) and no fingerprint.
var SEED = `(function (n) {
  var c = document.createElement("canvas"); c.width = c.height = 96;
  var g = c.getContext("2d"); g.fillStyle = "#777"; g.fillRect(0, 0, 96, 96);
  g.fillStyle = "#333"; g.fillRect(30, 30, 10, 10); g.fillRect(56, 30, 10, 10); g.fillRect(36, 60, 24, 6);
  var thumb = c.toDataURL("image/jpeg", 0.75);
  return new Promise(function (res, rej) {
    var req = indexedDB.open("facetag", 2);
    req.onupgradeneeded = function () {
      var db = req.result;
      ["clips", "blobs", "faces"].forEach(function (s) { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, s === "clips" ? { keyPath: "id", autoIncrement: true } : { keyPath: "id" }); });
    };
    req.onsuccess = function () {
      var db = req.result, tx = db.transaction(["clips", "blobs"], "readwrite");
      for (var i = 0; i < n; i++) {
        var add = tx.objectStore("clips").add({ at: Date.now() - (n - i) * 60000, alert: "SEED", mode: "manual", dur: 3, size: 10, mime: "video/webm", thumb: null, visit: 0, faceThumb: thumb });
        add.onsuccess = function (ev) { tx.objectStore("blobs").put({ id: ev.target.result, blob: new Blob([new Uint8Array(10)]) }); };
      }
      tx.oncomplete = function () { db.close(); res(true); };
      tx.onerror = function () { rej(tx.error); };
    };
    req.onerror = function () { rej(req.error); };
  });
})`;
var FACE_COUNT = `new Promise(function (res) {
  var req = indexedDB.open("facetag", 2);
  req.onsuccess = function () { var db = req.result, r = db.transaction("faces").objectStore("faces").count(); r.onsuccess = function () { db.close(); res(r.result); }; };
})`;
var FACE_IDS = `new Promise(function (res) {
  var req = indexedDB.open("facetag", 2);
  req.onsuccess = function () { var db = req.result, r = db.transaction("faces").objectStore("faces").getAllKeys(); r.onsuccess = function () { db.close(); res(r.result); }; };
})`;
var CLIP_IDS = `new Promise(function (res) {
  var req = indexedDB.open("facetag", 2);
  req.onsuccess = function () { var db = req.result, r = db.transaction("clips").objectStore("clips").getAllKeys(); r.onsuccess = function () { db.close(); res(r.result); }; };
})`;
var TAP_REC = `(function () { var e = document.getElementById("rec"); e.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); return true; })()`;

var failures = [];
function check(name, ok, detail) {
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  (" + detail + ")" : ""));
  if (!ok) failures.push(name);
}

async function main() {
  var srv = await serve();
  var chrome = launchChrome("http://127.0.0.1:" + PORT + "/Index.html");
  try {
    var ev = await cdpConnect();
    await waitFor(ev, `!!document.getElementById("start")`, "the page");
    await ev(`(function () { var b = document.getElementById("start"); b.click(); return true; })()`);
    await waitFor(ev, `document.getElementById("panel").hidden`, "Start to finish (models, camera, mic)", 180000);
    await waitFor(ev, `__t.mics.length >= 1`, "the microphone");

    // A. a dead mic track is replaced before the next clip
    var calls0 = await ev(`__t.audioCalls`);
    // stop() does not fire "ended"; iOS does, so both are sent.
    await ev(`(function () { var t = __t.mics[__t.mics.length - 1].getAudioTracks()[0]; t.stop(); t.dispatchEvent(new Event("ended")); return true; })()`);
    await ev(TAP_REC);
    var started = await ev(`__t.recStreams.length`);
    check("A1 no clip starts on a dead mic", started === 0, "recorders made: " + started);
    var calls1 = await waitFor(ev, `__t.audioCalls > ${calls0} ? __t.audioCalls : 0`, "a fresh microphone request", 10000).catch(function () { return calls0; });
    check("A2 the microphone is asked for again", calls1 === calls0 + 1, "audio requests before " + calls0 + ", after " + calls1);
    await waitFor(ev, `__t.mics.length >= 2`, "the second mic stream", 10000).catch(function () {});
    await ev(TAP_REC);
    var a = await ev(`(function () { var s = __t.recStreams[__t.recStreams.length - 1]; var t = s && s.getAudioTracks()[0]; return s ? { has: !!t, live: !!t && t.readyState === "live" } : null; })()`);
    check("A3 the next clip records a live audio track", !!a && a.has && a.live, JSON.stringify(a));
    await ev(TAP_REC);   // stop that clip (not kept: no alert)

    // B. the AudioContext is not running: the clip takes the raw mic track
    await ev(`__t.ctx.suspend().then(function () { __t.ctx.__resume = __t.ctx.resume; __t.ctx.resume = function () { return Promise.resolve(); }; return true; })`);
    var n0 = await ev(`__t.recStreams.length`);
    await ev(TAP_REC);
    var b = await ev(`(function () { var s = __t.recStreams[__t.recStreams.length - 1]; var t = s && s.getAudioTracks()[0]; var m = __t.mics[__t.mics.length - 1].getAudioTracks()[0]; return { made: __t.recStreams.length, hasAudio: !!t, isMic: !!t && t.id === m.id }; })()`);
    check("B1 a clip starts while the context is stopped", b.made === n0 + 1, "recorders " + n0 + " -> " + b.made);
    check("B2 that clip carries the raw mic track", b.hasAudio && b.isMic, JSON.stringify(b));
    await ev(TAP_REC);
    await ev(`(function () { __t.ctx.resume = __t.ctx.__resume; return __t.ctx.resume().then(function () { return true; }); })()`);

    // C. closing Clips mid-backfill leaves the rest for the next visit
    await ev(SEED + "(4)");
    await ev(`(function () { document.getElementById("clipsBtn").click(); return true; })()`);
    await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 1; })`, "the first backfilled fingerprint", 120000);
    await ev(`(function () { document.getElementById("clipsClose").click(); return true; })()`);
    await sleep(1500);
    await ev(`(function () { document.getElementById("clipsBtn").click(); return true; })()`);
    var c = await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 4 ? n : 0; })`, "all four backfilled fingerprints", 90000).catch(function () { return ev(FACE_COUNT); });
    check("C  reopening Clips finishes the backfill", c === 4, "fingerprints stored: " + c);

    // D. Forget face data during a backfill leaves nothing behind
    await ev(`(function () { document.getElementById("clipsClose").click(); return true; })()`);
    await ev(SEED + "(4)");
    await ev(`(function () { document.getElementById("clipsBtn").click(); return true; })()`);
    await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 5; })`, "the first new backfilled fingerprint", 90000);
    await ev(`(function () { document.querySelector('#clipsTabs [data-view="groups"]').click(); return true; })()`);
    // The setting must be off in the same turn as the tap, before the wipe has finished.
    var forgot = await waitFor(ev, `(function () { var b = Array.prototype.find.call(document.querySelectorAll("#clips button"), function (x) { return /Forget face data/.test(x.textContent); }); if (!b) return null; b.click(); return { off: !document.getElementById("faceGroups").checked }; })()`, "the Forget button", 10000);
    check("D1 Forget turns the setting off at once", !!forgot && forgot.off, JSON.stringify(forgot));
    await sleep(15000);
    var d = await ev(FACE_COUNT);
    check("D2 Forget face data stops the backfill", d === 0, "fingerprints left: " + d);

    // E. face groups back on: every clip is sorted again, without a reload
    await ev(`(function () { document.getElementById("faceGroups").click(); return document.getElementById("faceGroups").checked; })()`);
    await ev(`(function () { document.getElementById("clipsClose").click(); document.getElementById("clipsBtn").click(); return true; })()`);
    var e8 = await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 8 ? n : 0; })`, "all eight fingerprints after re-enabling", 120000).catch(function () { return ev(FACE_COUNT); });
    check("E  re-enabling after Forget sorts the clips again", e8 === 8, "fingerprints stored: " + e8);

    // F. delete one clip while the backfill of four new ones runs
    await ev(`(function () { document.getElementById("clipsClose").click(); return true; })()`);
    await ev(SEED + "(4)");
    var ids = await ev(CLIP_IDS);
    var victim = Math.min.apply(null, ids.slice(-4));   // the oldest of the four new clips
    await ev(`(function () { document.getElementById("clipsBtn").click(); return true; })()`);
    await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 9; })`, "the first of the new fingerprints", 90000);
    var deleted = await ev(`(function () { document.querySelector('#clipsTabs [data-view="all"]').click(); var row = document.querySelector('#clipList button.row[data-id="${victim}"]'); if (!row) return false; row.click(); var b = document.getElementById("clipDelete"); if (b.disabled) return false; b.click(); return true; })()`);
    var f = await waitFor(ev, FACE_COUNT + `.then(function (n) { return n >= 11 ? n : 0; })`, "the eleven surviving fingerprints", 90000).catch(function () { return ev(FACE_COUNT); });
    var faceIds = await ev(FACE_IDS), clipIds = await ev(CLIP_IDS);
    check("F1 the deleted clip is gone", deleted && clipIds.indexOf(victim) < 0, "deleted " + victim + ", clips left " + clipIds.length);
    check("F2 the other clips are all sorted without a reload", f === 11, "fingerprints stored: " + f);
    check("F3 no fingerprint row for the deleted clip", faceIds.indexOf(victim) < 0, "rows: " + faceIds.join(","));
  } catch (e) {
    check("run completed", false, e.message);
  } finally {
    try { chrome.proc.kill(); } catch (e) {}
    srv.close();
    await sleep(500);
    try { fs.rmSync(chrome.dir, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(failures.length ? "\n" + failures.length + " failing" : "\nall passed");
  process.exit(failures.length ? 1 : 0);
}
main();
