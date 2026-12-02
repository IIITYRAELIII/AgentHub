# Copying fragments of list items

The list clipboard projection from [ADR-HUB-443](ADR-HUB-443-message-list-copy.md)
added a source ordinal whenever the selection intersected an ordered item.
Selecting only `518` within item three pasted `3. 518`, and the rich clipboard
contained an ordered item.

An item contributes its marker when the selection covers its own selectable
content. A nested list supplies its own item markers. A partial item contributes
the selected content and its boundary within the copied range. The rich fragment
keeps partial items outside list markup and preserves source numbering for
whole items. The same text serves keyboard copy and the selection menu.
Clipboard projection uses the browser range and leaves quote source offsets
and whole-message Markdown copy with their existing owners.

The Edge clipboard checks cover keyboard copy and paste into plain and rich
editors, the real selection-menu copy, partial edges, nested items and source
ordinals. The production message DOM retains its original content and numbering.
