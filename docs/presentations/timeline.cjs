// Shared timeline for the SyntaxEngine advert.
// Loaded by advert.html in the browser and by soundtrack.js in Node, so the
// animation and the soundtrack are driven by the same numbers.
(function (root, factory) {
  const T = factory();
  if (typeof module === 'object' && module.exports) module.exports = T;
  else root.TIMELINE = T;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Durations in seconds. Offsets are relative to each scene's start.
  const SCENES = [
    { id: 'intro', dur: 4.2 },
    {
      id: 'terminal', dur: 4.8,
      type: { start: 0.5, text: 'syntax-engine generate grammar.txt --target rust', charMs: 28, spaceExtraMs: 45 },
      note: 3.3,
    },
    { id: 'pipeline', dur: 6.8, nodeStart: 0.4, nodeStep: 0.95 },
    { id: 'artifacts', dur: 4.0, fileStart: 0.3, fileStep: 0.34, gate: 2.4 },
    { id: 'targets', dur: 4.8, chipStart: 0.4, chipStep: 0.36 },
    { id: 'savant', dur: 4.0 },
    { id: 'outro', dur: 3.6 },
  ];

  function build() {
    const scenes = [];
    let t = 0;
    for (const s of SCENES) {
      scenes.push({ ...s, start: t });
      t += s.dur;
    }
    const byId = Object.fromEntries(scenes.map(s => [s.id, s]));
    return { duration: t, scenes, byId };
  }

  return { SCENES, build };
});
