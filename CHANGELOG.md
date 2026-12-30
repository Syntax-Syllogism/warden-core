# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.12.0] - 2026-12-30

### Added

- Applied provisioning grants now carry optional `apiName` (from resolved `Name` or `DeveloperName`), omitted when unknown

## [0.11.0] - 2026-12-29

### Fixed

- Freeze and unfreeze carry `data.partialResult` when cancelled between batches or when a later batch throws, listing the users needing no change plus those with a save result. Users with no result are left out; after a thrown write, those in the failing batch may still have been changed
- Fixed reference casing resolution and DML chunking

## [0.10.0] - 2026-12-24

### Added

- Provision apply results now report each assignment the run created in a `grants` list on every user result, with the grant type, target Id, label, persona reference strings and created assignment Id

## [0.9.0] - 2026-12-22

### Changed

- Provisioning reads user assignment state in batches rather than one lookup at a time
- Provisioning plans are consolidated into a single code path shared by provisioning commands
- Interrupted apply operations keep the partial results they had already produced

### Security

- Access queries escape values embedded in SOQL literals to prevent query injection

## [0.8.1] - 2026-12-15

### Changed

- Internal maintenance and tooling updates

## [0.8.0] - 2026-12-09

### Changed

- SOQL reads now paginate through large result sets
- sObject DML operations are chunked into batches
- Frozen-login reads are batched into fewer queries

### Fixed

- Provisioning role resolution is now deterministic, so the same input always produces the same role assignment

## [0.7.3] - 2026-11-30

### Fixed

- Persona-strip warnings now display as readable messages

## [0.7.2] - 2026-11-23

### Security

- Resolved open Dependabot security alerts by refreshing transitive dependencies and applying version overrides

## [0.7.1] - 2026-11-17

### Changed

- Internal maintenance and tooling updates

## [0.7.0] - 2026-11-09

### Changed

- Internal maintenance and tooling updates

## [0.6.0] - 2026-10-17

### Added

- Persona-scoped revocation planning in the user-lifecycle engine

## [0.5.0] - 2026-10-02

### Added

- Optional cleanup for failed provisioning
- Provision related records before User saves with context lookups

## [0.4.1] - 2026-09-30

### Fixed

- Provision plan/apply JSON results preserve source context, null match fields, and default error messages from the single-call workflow.
- Provision apply summaries include planned license shortfalls, and provisioning options accept an internal `personasSupplied` override.

## [0.4.0] - 2026-09-27

### Added

- Default English renderer messages, CLI-equivalent provision and access human output, and snapshot-to-lifecycle output adapter.

### Changed

- User and users-file UI hints share one exclusive choice; diff persona-file hints depend on the users file.

## [0.2.0] - 2026-09-26

### Added

- Warden domain logic extracted as a reusable core library for use across Warden CLI and VS Code extension, and a potential future SFDX package
- Zod file-format schemas and generated JSON Schema artifacts for validation and type-safety

## [0.1.0] - 2026-09-26

### Changed

- Internal maintenance and tooling updates
