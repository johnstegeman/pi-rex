// scripts/ci/packages.mjs
// The package list this repo's gates pin, in one place.
//
// Several assertions across three test files derive from this list — the manifest's
// extension paths, the real-repo gate map, the discovery list, and the dep-mirror
// OK line and its test. Kept as four literals, adding a package meant remembering all
// four, and a forgotten one failed as "the pin is red" rather than "the list changed".
// This constant is the list: each assertion derives from it, so one edit moves them all
// and a package added to packages/ without being registered still goes red.
export const EXPECTED_PACKAGES = ['codemode-bootstrap', 'pi-beads', 'pi-subagents', 'pi-superpowers-plus', 'pi-vcs'];
