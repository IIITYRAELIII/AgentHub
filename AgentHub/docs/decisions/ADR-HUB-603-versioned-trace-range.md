# ADR-HUB-603 — Versioned proof for Codex trace ranges

The browser opts in to `turn-range-v1` for opening trace details and recovering
exact citation groups. The trace owner resolves the catalog Thread before
opening its rollout. The file's session record must match that Thread.

A retained verified projection or the shared reverse lifecycle search supplies
the start of the requested turn. The reader verifies the complete start record
on the open file and parses from that byte to the captured source length.
Group IDs, order, exact native item selection and duplicate rejection within
that interval use the existing parser. If the seek finds competing starts or
cannot prove the boundary, fresh requests use the full-prefix reader. An exact
group absent from the candidate interval also uses the full-prefix reader so an
old explicit record remains reachable.

The versioned SHA-256 binds the interval start, file identity, session
generation, turn ID and all covered bytes. The captured source length pins the
end for pagination. Changes outside the covered bytes do not invalidate a
settled proof if its file and session identity still match. Newly appended bytes
are considered by fresh requests. A frozen request revalidates its own proof
and cannot silently switch to another interval. Unversioned digests still
verify the entire original prefix. Citation content, surface and selection
hashes still authorize rendering in the browser.

Worker spans count actual seek, provenance and source bytes, including refusals.
The existing command ID links the worker spans to the page or citation paint.
The timings carry only bounded metadata.
