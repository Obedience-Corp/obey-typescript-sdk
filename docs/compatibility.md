# Compatibility

Status: pre-release. No version of this SDK has been verified against a
running Obey CLI or daemon yet.

| Item               | Target                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| Node.js            | 24 or newer                                                                                           |
| Module format      | ESM only                                                                                              |
| Obey CLI           | 0.12.0 or newer, with `obey doctor --json --capabilities-only`                                        |
| Behavior reference | `obey-go-sdk` v0.3.0                                                                                  |
| Conformance corpus | `obey-go-sdk` commit `4277561a9d25c01b0be8760964e6f082ec0b3a62`, 68 fixtures, no `corpus_version` yet |

Conformance status: 67 of 68 fixtures are asserted against `src/core`.
`legacy_read_failure` is skipped: it has no stdout records, and classifying
its stderr belongs to the process layer.

The SDK reads capabilities from the CLI and the daemon and never infers
support from a version number.

Verified combinations will be listed here once there is a client and a
real-daemon test lane.
