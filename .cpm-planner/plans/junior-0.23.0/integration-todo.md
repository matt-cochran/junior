# CAND integration to-dos found in lane review

- L-CFG: setup-doctor.ts loadTestedPi (~203), readJevProvider (~276), readJevLimits (~285), coldBuildWarning (~613) still read delivery.config.json directly; route through readProjectConfig (new init puts pi/provider/model in delivery.local.json).
- L-CFG: generated-header exclusion only in buildWholeChangeSubject (--whole-change). Apply hasGeneratedHeader to per-file implementation subjects too (adr-cli check path / gate excludeSubjects via readSource).
- L-CFG: `junior update` pi pin refresh uses configWritePath('pi'); when local exists but pi lives in delivery.config.json the project pin is not refreshed. Refresh whichever file holds pi.
- isolation.ts configuredIsolationSetup reads delivery.config.json directly and was not assigned (L-LOCK owns the file); migrate it.
- Final sweep: grep both quote styles for delivery.config.json reads outside tests.
- L-GATE x adr-cli: slimFinding (compact latest.json, adr-cli.ts / adr-cli-check.ts after L-STRUCT) must keep `subject` (and evidence/rationale) so `adr decide` can record the subject; adr-cli.test.ts "a compacted latest.json slims unscored findings to the decide fields" fails until then.
