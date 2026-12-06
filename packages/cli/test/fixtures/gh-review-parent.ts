// A stand-in gateway: posts a review (or, with argv[3] "approve", an
// approval) through the gh at argv[2] the way the gateway does, then idles
// until the test kills it.
import { createPullRequestApproval, createPullRequestReview } from "../../src/adapters/github";

const deps = { findBinary: () => process.argv[2] };
const post = process.argv[3] === "approve"
  ? createPullRequestApproval({ slug: "o/r", pr: 1, commitId: "abc", body: "approved" }, deps)
  : createPullRequestReview({ slug: "o/r", pr: 1, commitId: "abc", body: "summary", event: "COMMENT", comments: [] }, deps);
void post.catch(() => {});
setInterval(() => {}, 1_000);
