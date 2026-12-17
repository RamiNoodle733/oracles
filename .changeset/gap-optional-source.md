---
'@tanstack/oracles': patch
---

gap CLI: `--source` is optional. With no `--source`, a check runs every oracle file and tests their coverage of every file an `owns` entry names: the full check. With `--source`, it runs the oracle files that own code of those files, also when that code has no mutant, and `--only` runs only the owners of the selected mutants. The new `--no-mutants` flag runs the oracles once and does not test their coverage, and the report says so. With it, an option that selects mutants (`--only`, `--gaps-of`, `--sample`, `--diff-base` or `--mutants`) selects nothing, and `--gaps-of` refuses the report of a check that ran with it. An `owns` entry that names a directory now refuses the run with exit 2 and names the entry. Before, the run was refused for another cause, such as no owner of the `--source` code.
