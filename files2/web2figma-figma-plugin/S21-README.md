# v1.4.2 S2.1
Only Figma plugin changed. Import manifest.json and reuse original MiniEats JSON in a fresh design file. Chrome extension unchanged.

- Classify styled links as buttons/cards rather than all as links; add visible category headings.
- Group compatible root-link instances across devices, with original link metadata on each instance. Library masters are not wired to screen destinations. Verify actual Figma reactions and hover after sharing.
- Centered single-line Auto Layout buttons can share different captured widths; instances resize to original size. Other geometry stays strict. Hug inference limited to unshared, non-hover buttons whose measured content and padding match capture. Full responsive sizing deferred.
- Text properties for multiple text layers, shared across matching hover paths. Different single-line text may share if style and geometry match; multiline text, SVG differences, different fills, nested links remain conservative. Not a full article-card template engine or icon swap implementation.
- No Figma runtime test performed. Verify visual fidelity, instance text, independent link destinations, hover, category titles, resize and S1 bindings. Do not approve on screenshot alone.

Run `node --check code.js`, `node tests/s1.test.cjs <original-json>`, `node tests/s21.test.cjs <original-json>`. S2 historical test is superseded because its strict link/device separation is intentionally changed.
