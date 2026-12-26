import { basename } from "node:path";
import type {
  Reporter,
  TestCase,
  TestError,
  TestResult,
  FullResult,
  TestStep,
} from "@playwright/test/reporter";

// Playwright's default diagnostics may contain signed URLs, cookies, or request
// bodies. Keep source locations and static test names, never browser data.
function location(value?: { file: string; line: number; column: number }) {
  if (!value) return "no source location";
  return `${basename(value.file)}:${value.line}:${value.column}`;
}

function failedStep(steps: TestStep[]): TestStep | undefined {
  const step = steps.find((item) => item.error);
  return step && (failedStep(step.steps) ?? step);
}

export default class SuiteReporter implements Reporter {
  private passed = 0;
  private failed = 0;

  onTestEnd(test: TestCase, result: TestResult) {
    const label = `${test.title} (${(result.duration / 1000).toFixed(1)}s)`;
    if (result.status === "passed") {
      this.passed++;
      console.log("PASS", label);
      return;
    }
    this.failed++;
    const step = failedStep(result.steps);
    console.error(
      "Error:",
      result.status,
      label,
      step?.category ?? "test",
      location(result.error?.location ?? step?.location ?? test.location),
    );
    for (const ann of test.annotations) {
      if (ann.type === "sanitized-diag" && ann.description) {
        console.error("Diag:", ann.description);
      }
    }
  }

  onError(error: TestError) {
    console.error("Error: test runner failed at", location(error.location));
  }

  onEnd(result: FullResult) {
    console.log(
      `${this.passed} passed, ${this.failed} failed (${result.status})`,
    );
  }
}
