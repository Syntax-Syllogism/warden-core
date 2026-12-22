# Contributing to warden-core

Thank you for your interest in contributing to warden-core! This is a hobbyist project, and we welcome all kinds of contributions.

## How to Contribute

1. **Report Bugs:** If you find a bug, please open an issue with a clear description and steps to reproduce.
1. **Suggest Features:** Have an idea? Open an issue to discuss it.
1. **Open an issue, not a pull request.** This repository does not accept pull requests. Describe the problem or proposed change in an issue, and include a minimal example or the steps to reproduce it.

## Development Setup

See the [README](README.md) for instructions on how to set up the project locally.

## Test Coverage

`npm test` checks the global c8 thresholds and separate thresholds for
`src/access`, `src/lifecycle`, `src/matching`, `src/provisioning`,
`src/relatedRecords`, `src/shared` and `src/useCases`. The
[directory coverage check](scripts/check-coverage-dirs.mjs) uses covered and total
counts from `coverage/coverage-summary.json` across each directory and its
subdirectories. It checks lines, statements, functions, and branches.

## Code of Conduct

Please note that this project is released with a [Contributor Code of Conduct](CODE_OF_CONDUCT.md). By participating in this project you agree to abide by its terms.
