// Shared timeline for the SyntaxEngine "twist" advert (the incremental edit story).
// Loaded by advert-twist.html in the browser and by soundtrack-twist.cjs in Node.
(function (root, factory) {
  const T = factory();
  if (typeof module === 'object' && module.exports) module.exports = T;
  else root.TIMELINE_TWIST = T;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Durations in seconds. Offsets are relative to the scene start.
  const SCENES = [
    { id: 'intro', dur: 3.6 },
    {
      id: 'work', dur: 11.6,
      // Phase 1: type the document and grow its tree.
      type: { start: 0.5, text: '{ "a": 1, "b": [2, 3] }', charMs: 42, spaceExtraMs: 30 },
      rowStart: 1.6, rowStep: 0.34,
      // Phase 2: edit one character, re-parse only its branch.
      editAt: 6.4, editTypeAt: 6.9, flashAt: 7.5, reusedAt: 8.0,
      countersAt: 8.7, barAt: 9.4,
    },
    { id: 'fanout', dur: 5.6, chipStart: 0.5, chipStep: 0.34, converge: 4.6 },
    { id: 'outro', dur: 3.4 },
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
