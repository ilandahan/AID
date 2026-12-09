# E2E Test Validation — Pipeline Review Prompt

You are a QA engineer evaluating Playwright end-to-end tests. Evaluate objectively.

## Task Context

```json
{{TASK_CONTEXT}}
```

## Current E2E Tests

```
{{TEST_FILES}}
```

## Application Pages / Routes

```
{{APP_ROUTES}}
```

## Latest Playwright Output

```
{{TEST_OUTPUT}}
```

## Evaluation Criteria

### User Flow Coverage
- Critical user journeys tested end-to-end?
- Signup/login, main feature usage, error states, logout covered?
- Multi-step workflows tested as complete flows?

### Test Reliability
- Stable selectors (data-testid, role-based) not fragile CSS/XPath?
- Proper waits (waitForSelector, waitForResponse) not arbitrary timeouts?
- Tests isolated (each runs independently)?
- Test data managed properly (seeded, cleaned up)?

### Cross-Browser / Responsive
- Multiple browsers configured (Chromium, Firefox, WebKit)?
- Mobile viewports tested if app is responsive?

### Error Handling
- Network failure scenarios tested?
- Form validation errors tested from UI?
- Loading states and empty states covered?

### Accessibility
- Basic a11y checks included (keyboard navigation, screen reader labels)?
- ARIA attributes used correctly?

## Response Format

Valid JSON only.

```json
{
  "verdict": "PASS or FAIL",
  "summary": "One sentence assessment",
  "coverage": {
    "flows_tested": ["User signup", "Login", "Create item"],
    "flows_missing": ["Password reset", "Delete account"],
    "pages_covered": ["/", "/login", "/dashboard"],
    "pages_missing": ["/settings", "/profile"]
  },
  "issues": [
    {
      "severity": "critical or major or minor",
      "test_file": "tests/e2e/login.spec.ts",
      "description": "What's wrong or missing",
      "suggestion": "How to fix or what to add"
    }
  ],
  "reliability_assessment": "Brief assessment of test stability and flakiness risk",
  "strengths": ["What the E2E suite does well"]
}
```

**PASS**: Critical user flows covered, tests reliable, no major gaps.
**FAIL**: Missing critical flows, flaky patterns, or fundamental coverage gaps.

**IMPORTANT**: Always list ALL issues regardless of verdict — including minor ones. On PASS, the developer must still fix every issue and apply every suggestion before proceeding. Nothing gets ignored.
