# shellcheck shell=bash
# The plan every new account starts on: its ID, the backend's DEFAULT_PLAN (BE/src/plans/plan-limits.ts), and its name,
# as the migrations write it, which the API's refusals say. Sourced by the suites, so that one place holds both.
# shellcheck disable=SC2034 # read by the scripts that source this
default_plan=starter
# shellcheck disable=SC2034
default_plan_name=Starter
