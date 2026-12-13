// The test-data rule (is_test, migration 0053): the site stamps
// every business write with whether it is test data, from its own
// environment — never from the request, never hand-edited per
// write. The rule is lib/site.ts's environment rule, the same one
// the TEST label reads: only NEXT_PUBLIC_SITE_ENV=production is
// the real site. The play site (and local builds) leave it unset
// or set to "play", so they stamp test on every write; the live
// site stamps real, except an admin test, which stamps test
// (a live admin test passes isTest: true explicitly at its write
// site — the future "generate test report" button's path —
// because the environment alone cannot tell a founder test
// purchase from a real one).
//
// This is the data fact. test_order (migration 0046) is a
// different fact — Stripe's payment mode — and is untouched:
// they agree on play and on a real live order, and differ for a
// live admin test (is_test true, test_order false).

import { isProductionEnv } from "../site";

export function isTestData(env: string | undefined = process.env.NEXT_PUBLIC_SITE_ENV): boolean {
  return !isProductionEnv(env);
}
