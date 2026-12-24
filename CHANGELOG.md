# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Made order confirmation consumption durable and atomic for shared deployments, preventing a consumed token from being reused across replicas or restarts.
- Distinguished the current refresh token from its durable checkpoint so a failed rotation write does not cause restart-time reuse of a stale token.
- Added an optimistic-concurrency version precondition to customer profile updates.
