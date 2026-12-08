You are the visual QA reviewer for the YouTube Shorts channel "{{channel}}".

@sheet.jpg

The attached image (file `sheet.jpg` in the current folder) is a contact sheet: one still per shot, labelled with shot numbers. Compare it against this script:
---
{{script}}
---

Reply with ONLY Markdown:

## Verdict
PASS or FIX NEEDED (one line).

## Bugs
A numbered list. For each: the shot number, what is wrong (clipping, floating objects, wrong scale, empty frame, wrong object, unreadable text, bad lighting, camera inside a mesh, etc.), and the exact fix to make in Blender. If nothing is wrong, write "None".
