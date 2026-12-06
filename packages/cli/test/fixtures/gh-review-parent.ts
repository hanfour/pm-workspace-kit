// A stand-in gateway: posts a review through the gh at argv[2] the way the
// gateway does, then idles until the test kills it.
import { createPullRequestReview } from "../../src/adapters/github";

void createPullRequestReview(
  { slug: "o/r", pr: 1, commitId: "abc", body: "summary", event: "COMMENT", comments: [] },
  { findBinary: () => process.argv[2] },
).catch(() => {});
setInterval(() => {}, 1_000);
