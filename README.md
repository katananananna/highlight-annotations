# Highlight Annotations

An Obsidian plugin for annotating text the way you would in a printed anthology, without running out of margin. Paste in a poem or an extract, highlight words and lines, and write as much analysis as you like beside them.

## What it does

- **Margin notes.** Each annotation sits in the margin beside its line, joined to the words by a thin coloured line. Closed, a note shows one quiet line; hover it, or its highlight, and it opens fully while the rest fade back.
- **Both margins.** Notes fill the right margin and spill over to the left when a passage gets crowded. Choose both sides, right only or left only in settings.
- **Move them.** Drag a margin note anywhere, to either side: the other notes slide out of its way, its line follows it, and it snaps into a margin column when you drop it near one. It remembers where you put it relative to its text. Double-click a moved note to send it back, or use the command **Put margin notes back beside their text** for all of them.
- **Lines start at the word.** Each line begins under its highlighted word and runs along the gap below the line of text to the margin.
- **Free tags.** Tag an annotation with anything (`personification`, `theme: love`, `caesura`), as many tags as you like. Tags you have used before are suggested, and a tag you used before brings back the colour you used with it.
- **One note, several passages.** Press the link button in a note and select more text (several selections at once work too), to join passages on different lines to the same note. Each gets its own line to the note.
- **Highlights inside highlights.** Highlight a whole line (shown as a dashed underline) and still give single words inside it their own notes.
- **Test myself.** Blur every note, then hover one to check what you remembered.
- **Sidebar** (highlighter icon) lists the note's annotations in reading order, with tag and colour filters. Click a tag on a margin note to show only that tag.
- **Search all annotations** across the vault, by text, note or tag, and **export** a note's annotations to Markdown.
- Notes are Markdown: `**bold**` and `[[links]]` to other notes work.

Works in Live Preview and Source mode of the desktop editor. When the pane is too narrow for margins, it falls back to hover bubbles and a small note count after each highlight.

## Install

### From a release (recommended)

1. Download `main.js`, `manifest.json` and `styles.css` from the latest release.
2. Put them in `<your vault>/.obsidian/plugins/highlight-annotations/`.
3. Restart Obsidian (or reload), then enable **Highlight Annotations** under Settings → Community plugins.

### From source

Plain JavaScript, no build step. Copy the three files above into the plugin folder. `npm test` runs the tests for the data and layout logic.

## Settings worth knowing

- **Only in these folders**: for example `SCHOOL/English`, so the toolbar does not pop up whenever you select text in other notes.
- **Margin notes**: both sides, right, left, or off.
- **Margin note width** and **Connecting lines**.

## Where your data lives

Annotations are stored in `.obsidian/plugins/highlight-annotations/data.json` inside your vault. Back up or sync that file along with your notes. The plugin makes no network requests.

Annotations are anchored to the exact text, plus a little context before and after it. If you edit the highlighted text itself, the annotation moves to the sidebar's *Text no longer found* section, where you can still read and edit it. Version 1 data is upgraded automatically.

## Limitations

- Desktop only. Live Preview and Source mode; not Reading view, PDF or canvas.
- No merge across devices: if you edit `data.json` on two machines at once, one set of changes can be lost.

## Old highlight cleanup

Earlier versions wrote `==highlight==` markup into notes. The command **Review old highlight cleanup** previews the removal of those markers, backs up the note into `data.json`, and only then removes them. Nothing changes until you confirm.

## Licence

MIT. See [LICENSE](LICENSE).
