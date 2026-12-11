import { expect, test } from "bun:test";
import {
  requireEmptyMedia,
  requireServingVersion,
} from "../scripts/backup-preflight";

test("empty-bucket mode rejects media, pagination, or a failed list", () => {
  expect(() => requireEmptyMedia({ success: true, result: [] })).not.toThrow();
  for (const invalid of [
    null,
    { success: false, result: [] },
    { success: true, result: null },
    { success: true, result: [{ key: "media.jpg" }] },
    { success: true, result: [], result_info: { is_truncated: true } },
    { success: true, result: [], result_info: { cursor: "more" } },
    { success: true, result: [], result_info: { delimited: ["folder/"] } },
  ]) {
    expect(() => requireEmptyMedia(invalid)).toThrow();
  }
});

test("snapshot requires the pinned Worker to serve all traffic", () => {
  const version = "12345678-1234-1234-1234-123456789abc";
  const serving = { version_id: version, percentage: 100 };
  const envelope = (versions: object[]) => ({ deployments: [{ versions }] });

  expect(() =>
    requireServingVersion(envelope([serving]), version),
  ).not.toThrow();
  expect(() =>
    requireServingVersion(envelope([serving, serving]), version),
  ).toThrow();
  expect(() =>
    requireServingVersion(envelope([{ ...serving, percentage: 90 }]), version),
  ).toThrow();
  expect(() =>
    requireServingVersion(envelope([serving]), "aabbccdd"),
  ).toThrow();
  expect(() =>
    requireServingVersion(
      envelope([{ ...serving, version_id: "unexpected" }]),
      version,
    ),
  ).toThrow();
});
