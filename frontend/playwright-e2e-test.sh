#!/bin/bash
#
# Run Playwright E2E tests locally.
# Playwright starts and stops the Go server automatically for each invocation
# (see playwright.config.ts webServer).
#
# By default (--mode all) runs the comprehensive suite:
#   - Phase 1: All tests except registration in Protected mode
#   - Phase 2: Registration tests in Open mode
#   - Phase 3: Registration tests in Protected mode
#   - Phase 4: Registration tests in Disabled mode
#
# Usage: ./playwright-e2e-test.sh [OPTIONS] [playwright args...]
#
# Options:
#   --mode MODE    Test mode: all, protected, open, disabled, registration
#                  Default: all (comprehensive suite)
#                  - all: all non-registration tests in Protected mode plus
#                    registration tests in Open, Protected and Disabled modes
#                  - protected: all non-registration + protected registration tests
#                  - open: all non-registration + open registration tests
#                  - disabled: registration tests in Disabled mode only
#                  - registration: registration tests only (all 3 modes)
#
# Examples:
#   ./playwright-e2e-test.sh                    # Comprehensive suite (default)
#   ./playwright-e2e-test.sh --mode protected   # Protected mode
#   ./playwright-e2e-test.sh --mode open        # Open mode
#   ./playwright-e2e-test.sh --mode disabled    # Registration tests, Disabled mode
#   ./playwright-e2e-test.sh --mode registration # Registration tests (3 modes)
#   ./playwright-e2e-test.sh --headed           # Run with browser UI visible
#   ./playwright-e2e-test.sh --workers=1        # Run with single worker
#   ./playwright-e2e-test.sh --grep "login"     # Filter tests by name
#   ./playwright-e2e-test.sh tests/e2e/auth.spec.ts  # Run one file
#
# Git sync tests create their own temporary bare repositories (file://);
# GIT_ALLOW_LOCAL_REPOS=true is set automatically below.
#

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
FRONTEND_DIR="$ROOT_DIR/frontend"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Cleanup function
cleanup() {
    local exit_code=$?

    log_warn "Cleaning up..."

    if [ -n "${DB_FILE:-}" ]; then
        rm -f "$DB_FILE" 2>/dev/null || true
        rm -f "${DB_FILE}-shm" 2>/dev/null || true
        rm -f "${DB_FILE}-wal" 2>/dev/null || true
        log_info "Removed database file: $DB_FILE"
    fi

    # Remove all webpass test database files from /tmp
    rm -f /tmp/webpass-test-*.db 2>/dev/null || true
    rm -f /tmp/webpass-test-*.db-shm 2>/dev/null || true
    rm -f /tmp/webpass-test-*.db-wal 2>/dev/null || true
    rm -f /tmp/webpass-playwright-test.db 2>/dev/null || true
    rm -f /tmp/webpass-playwright-test.db-shm 2>/dev/null || true
    rm -f /tmp/webpass-playwright-test.db-wal 2>/dev/null || true

    if [ -n "${REGISTRATION_CODE_FILE:-}" ]; then
        rm -f "$REGISTRATION_CODE_FILE" 2>/dev/null || true
        log_info "Removed registration code file"
    fi

    if [ -n "${GIT_REPO_ROOT:-}" ] && [ -d "$GIT_REPO_ROOT" ]; then
        rm -rf "$GIT_REPO_ROOT"
        log_info "Removed git-repos directory: $GIT_REPO_ROOT"
    fi

    rm -rf /tmp/git-repos 2>/dev/null || true
    rm -f "$ROOT_DIR/core" 2>/dev/null || true

    log_info "Cleanup complete"
    return $exit_code
}

trap cleanup EXIT INT TERM HUP

cd "$ROOT_DIR"

if ! command -v go &> /dev/null; then
    log_error "Go is not installed. Please install Go 1.26+"
    exit 1
fi

if ! command -v node &> /dev/null; then
    log_error "Node.js is not installed. Please install Node.js 24+"
    exit 1
fi

log_info "Installing Go dependencies..."
go mod download

log_info "Installing frontend dependencies..."
cd "$FRONTEND_DIR"
npm ci

log_info "Building frontend (E2E flavour: exposes window.__webpass)..."
VITE_E2E=true npm run build

cd "$ROOT_DIR"

if [ -f "$ROOT_DIR/.env" ]; then
    log_info "Loading environment variables from .env..."
    set -a
    source "$ROOT_DIR/.env"
    set +a
fi

if [ -z "${JWT_SECRET:-}" ]; then
    JWT_SECRET=$(openssl rand -hex 32)
fi

DB_FILE="/tmp/webpass-test-$(date +%s).db"
REGISTRATION_CODE_FILE="/tmp/registration_code.txt"

# Base environment passed to Playwright (which passes it to the server).
export JWT_SECRET
export DB_PATH="$DB_FILE"
export STATIC_DIR=frontend/dist
export DISABLE_FRONTEND=false
export GIT_REPO_ROOT="$ROOT_DIR/git-repos"
# Git sync tests create isolated local bare repositories (file://).
export GIT_ALLOW_LOCAL_REPOS=true

mkdir -p "$GIT_REPO_ROOT"

log_info "Ensuring Playwright browsers are installed..."
if ! (cd "$FRONTEND_DIR" && npx playwright install chromium >/dev/null 2>&1); then
    log_warn "Browser installation failed. If tests fail to launch browsers, run:"
    log_warn "  cd frontend && npx playwright install chromium"
fi

# =============================================================================
# Parse command-line arguments
# =============================================================================
MODE="all"
PLAYWRIGHT_ARGS=()
SPECIFIC_TEST=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --mode)
            MODE="$2"
            shift 2
            ;;
        --mode=*)
            MODE="${1#*=}"
            shift
            ;;
        --grep|--grep-invert|--project|--reporter|--workers|--config|--timeout|--retries|--max-failures|--repeat-each|--shard)
            PLAYWRIGHT_ARGS+=("$1")
            if [ $# -ge 2 ]; then
                PLAYWRIGHT_ARGS+=("$2")
                shift 2
            else
                shift
            fi
            ;;
        -*)
            PLAYWRIGHT_ARGS+=("$1")
            shift
            ;;
        *)
            if [ -z "$SPECIFIC_TEST" ]; then
                SPECIFIC_TEST="$1"
            else
                PLAYWRIGHT_ARGS+=("$1")
            fi
            shift
            ;;
    esac
done

if [[ ! "$MODE" =~ ^(all|protected|open|disabled|registration)$ ]]; then
    log_error "Invalid mode: $MODE (valid: all, protected, open, disabled, registration)"
    exit 1
fi

set_protected_env() {
    export REGISTRATION_ENABLED=true
    export REGISTRATION_TOTP_SECRET="JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
    export REGISTRATION_TOTP_PERIOD=3600
    export REGISTRATION_TOTP_ALGO=SHA1
    export REGISTRATION_CODE_FILE="/tmp/registration_code.txt"
}

set_open_env() {
    export REGISTRATION_ENABLED=true
    export REGISTRATION_TOTP_SECRET=""
    export REGISTRATION_TOTP_PERIOD=""
    export REGISTRATION_TOTP_ALGO=""
    export REGISTRATION_CODE_FILE=""
}

set_disabled_env() {
    export REGISTRATION_ENABLED=false
    export REGISTRATION_TOTP_SECRET=""
    export REGISTRATION_TOTP_PERIOD=""
    export REGISTRATION_TOTP_ALGO=""
    export REGISTRATION_CODE_FILE=""
}

set_relaxed_rate_limits() {
    export RATE_LIMIT_ATTEMPTS=100
    export RATE_LIMIT_WINDOW_MINUTES=1
}

# If a specific test file is provided, pick the matching server mode.
if [ -n "$SPECIFIC_TEST" ]; then
    log_info "Running specific test file: $SPECIFIC_TEST"
    case "$SPECIFIC_TEST" in
        *registration-open*)
            set_open_env
            ;;
        *registration-disabled*)
            set_disabled_env
            ;;
        *)
            set_protected_env
            ;;
    esac
    set_relaxed_rate_limits

    cd "$FRONTEND_DIR"
    npx playwright test "$SPECIFIC_TEST" "${PLAYWRIGHT_ARGS[@]}"
    exit_code=$?
    cd "$ROOT_DIR"

    if [ $exit_code -ne 0 ]; then
        log_error "Tests failed (exit code: $exit_code)"
        exit $exit_code
    fi

    log_info ""
    log_info "========================================="
    log_info "All tests passed!"
    log_info "========================================="
    exit 0
fi

log_info "Test configuration:"
log_info "  Mode: $MODE"
log_info "  GIT_ALLOW_LOCAL_REPOS: true"

run_protected_mode() {
    log_info ""
    log_info "========================================="
    log_info "Protected Mode (TOTP code required)"
    log_info "========================================="
    set_protected_env
    set_relaxed_rate_limits

    local total_exit=0
    cd "$FRONTEND_DIR"
    npx playwright test --grep-invert "Registration" "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"
    if [ $total_exit -eq 0 ]; then
        cd "$FRONTEND_DIR"
        npx playwright test tests/e2e/registration-protected.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
        cd "$ROOT_DIR"
    fi
    return $total_exit
}

run_open_mode() {
    log_info ""
    log_info "========================================="
    log_info "Open Mode (no TOTP required)"
    log_info "========================================="
    set_open_env
    set_relaxed_rate_limits

    local total_exit=0
    cd "$FRONTEND_DIR"
    npx playwright test --grep-invert "Registration" "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"
    if [ $total_exit -eq 0 ]; then
        cd "$FRONTEND_DIR"
        npx playwright test tests/e2e/registration-open.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
        cd "$ROOT_DIR"
    fi
    return $total_exit
}

run_disabled_mode() {
    log_info ""
    log_info "========================================="
    log_info "Disabled Mode (registration not allowed)"
    log_info "========================================="
    set_disabled_env
    set_relaxed_rate_limits

    cd "$FRONTEND_DIR"
    npx playwright test tests/e2e/registration-disabled.spec.ts "${PLAYWRIGHT_ARGS[@]}"
    local exit_code=$?
    cd "$ROOT_DIR"
    return $exit_code
}

run_registration_mode() {
    log_info ""
    log_info "========================================="
    log_info "Registration Tests - All 3 Modes"
    log_info "========================================="
    local total_exit=0

    set_open_env
    set_relaxed_rate_limits
    log_info "Running Open mode registration tests..."
    cd "$FRONTEND_DIR"
    npx playwright test tests/e2e/registration-open.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"

    set_protected_env
    log_info "Running Protected mode registration tests..."
    cd "$FRONTEND_DIR"
    npx playwright test tests/e2e/registration-protected.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"

    set_disabled_env
    log_info "Running Disabled mode registration tests..."
    cd "$FRONTEND_DIR"
    npx playwright test tests/e2e/registration-disabled.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"

    return $total_exit
}

run_all_tests() {
    log_info ""
    log_info "========================================="
    log_info "Comprehensive Test Suite"
    log_info "========================================="
    log_info ""
    log_info "Phase 1: All other tests in Protected mode"
    log_info "Phase 2: Registration tests in Open mode"
    log_info "Phase 3: Registration tests in Protected mode"
    log_info "Phase 4: Registration tests in Disabled mode"
    log_info ""

    local total_exit=0

    # Phase 1: all non-registration tests in Protected mode (relaxed rate limits)
    set_protected_env
    set_relaxed_rate_limits
    cd "$FRONTEND_DIR"
    npx playwright test --grep-invert "Registration" "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
    cd "$ROOT_DIR"

    # Phase 2: Registration tests in Open mode
    if [ $total_exit -eq 0 ]; then
        set_open_env
        log_info ""
        log_info "Running Open mode registration tests..."
        cd "$FRONTEND_DIR"
        npx playwright test tests/e2e/registration-open.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
        cd "$ROOT_DIR"
    fi

    # Phase 3: Registration tests in Protected mode
    if [ $total_exit -eq 0 ]; then
        set_protected_env
        log_info ""
        log_info "Running Protected mode registration tests..."
        cd "$FRONTEND_DIR"
        npx playwright test tests/e2e/registration-protected.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
        cd "$ROOT_DIR"
    fi

    # Phase 4: Registration tests in Disabled mode
    if [ $total_exit -eq 0 ]; then
        set_disabled_env
        log_info ""
        log_info "Running Disabled mode registration tests..."
        cd "$FRONTEND_DIR"
        npx playwright test tests/e2e/registration-disabled.spec.ts "${PLAYWRIGHT_ARGS[@]}" || total_exit=$?
        cd "$ROOT_DIR"
    fi

    return $total_exit
}

TOTAL_EXIT_CODE=0

case $MODE in
    all)
        run_all_tests || TOTAL_EXIT_CODE=$?
        ;;
    protected)
        run_protected_mode || TOTAL_EXIT_CODE=$?
        ;;
    open)
        run_open_mode || TOTAL_EXIT_CODE=$?
        ;;
    disabled)
        run_disabled_mode || TOTAL_EXIT_CODE=$?
        ;;
    registration)
        run_registration_mode || TOTAL_EXIT_CODE=$?
        ;;
esac

if [ $TOTAL_EXIT_CODE -ne 0 ]; then
    log_error "Tests failed (exit code: $TOTAL_EXIT_CODE)"
    exit $TOTAL_EXIT_CODE
fi

log_info ""
log_info "========================================="
log_info "All tests passed!"
log_info "========================================="

exit 0
