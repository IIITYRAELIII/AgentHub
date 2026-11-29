# ADR-HUB-584 — Keep ordinary Test independent of the local installation

An ordinary Test integrates the exact Task result into dev. A build from another
dev commit can be installed while both branches already contain the publication
that supplies inherited notes and package versions. Selecting an installation
does not make that checkout an input to the Git merge.

Fresh Test uses the registered base and exact durable published metadata in Git.
The publication must be contained where the existing Test metadata owner
requires it. The captured publication and selected result are still rechecked
through the original operation. The installed-source verifier runs for explicit
adoption and for an existing original that already contains its historical
installed-source binding. Release installation verification retains its owner.
