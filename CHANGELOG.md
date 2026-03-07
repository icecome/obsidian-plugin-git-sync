# Changelog

All notable changes to this project will be documented in this file.

## [1.0.0] - 2024-01-01

### Added
- Initial release
- SSH and HTTPS authentication support
- Git credential manager integration (Windows, macOS, Linux)
- Auto sync functionality with configurable interval
- Real-time status bar display with change statistics
  - Shows branch name
  - Shows added/modified/deleted file counts
  - Shows remote configuration status
- Connection diagnostics tools
  - SSH connection test and detailed diagnostics
  - Environment diagnostics
  - Credential status check
- Security features
  - Command injection protection via SafeExec
  - Path traversal protection for repository paths
  - Sensitive information sanitization in error messages
  - Input validation for URLs, branch names, commit messages
  - Secure credential storage using system credential managers
  - URL credential detection and warning
- File change statistics with correct categorization
  - Added files (untracked and staged)
  - Modified files
  - Deleted files
- Debounced status bar updates on file changes
