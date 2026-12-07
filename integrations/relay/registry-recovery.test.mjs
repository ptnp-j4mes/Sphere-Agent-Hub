import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  issueUser,
  enrollUser,
  authenticateUser,
  revokeUser,
  listUsers,
} from "./registry-sqlite.mjs";
import {
  backupRegistry,
  verifyRegistryBackup,
  restoreRegistryForReenrollment,
} from "./registry-recovery.mjs";
const host = "p9-recovery.example.com";
async function fixture(t) {
  const dir = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p9-backup-")),
  );
  t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  const source = NodePath.join(dir, "source"),
    backup = NodePath.join(dir, "backup"),
    restored = NodePath.join(dir, "restored");
  const active = await enrollUser(source, host, await issueUser(source, host, "active"));
  const revoked = await enrollUser(source, host, await issueUser(source, host, "revoked"));
  const pending = await issueUser(source, host, "pending");
  return { dir, source, backup, restored, active, revoked, pending };
}
NodeTest.test(
  "P9 consistent backup restores user records to fresh storage without reviving old devices or enrollment codes",
  async (t) => {
    const f = await fixture(t);
    const receipt = await backupRegistry(f.source, f.backup);
    NodeAssert.equal(receipt.users, 3);
    NodeAssert.equal((await verifyRegistryBackup(f.backup)).devices, 2);
    await revokeUser(f.source, "revoked");
    const restored = await restoreRegistryForReenrollment(f.backup, f.restored);
    NodeAssert.deepEqual(restored, {
      users: 3,
      devices: 0,
      enrollments: 0,
      requiresReenrollment: true,
    });
    NodeAssert.equal(await authenticateUser(f.restored, host, f.active.key), null);
    NodeAssert.equal(await authenticateUser(f.restored, host, f.revoked.key), null);
    NodeAssert.equal(await enrollUser(f.restored, host, f.pending), null);
    NodeAssert.ok(await authenticateUser(f.source, host, f.active.key));
    NodeAssert.equal(await authenticateUser(f.source, host, f.revoked.key), null);
    const newDevice = await enrollUser(
      f.restored,
      host,
      await issueUser(f.restored, host, "active"),
    );
    NodeAssert.ok(await authenticateUser(f.restored, host, newDevice.key));
    NodeAssert.notEqual(newDevice.scope, f.active.scope);
    NodeAssert.equal((await listUsers(f.restored)).length, 3);
    NodeAssert.equal(
      (await verifyRegistryBackup(f.backup)).devices,
      2,
      "Original backup remains intact",
    );
  },
);
NodeTest.test("P9 backup and restoration never overwrite existing state", async (t) => {
  const f = await fixture(t);
  await backupRegistry(f.source, f.backup);
  await NodeAssert.rejects(backupRegistry(f.source, f.backup), { code: "EEXIST" });
  await NodeAssert.rejects(restoreRegistryForReenrollment(f.backup, f.source), { code: "EEXIST" });
  NodeAssert.ok(await authenticateUser(f.source, host, f.active.key));
});
NodeTest.test(
  "P9 tampered or insecure backup refuses restore before creating destination",
  async (t) => {
    const f = await fixture(t);
    await backupRegistry(f.source, f.backup);
    const db = NodePath.join(f.backup, "relay-users.sqlite");
    await NodeFSP.chmod(db, 0o644);
    await NodeAssert.rejects(verifyRegistryBackup(f.backup), /private|unsafe/i);
    await NodeFSP.chmod(db, 0o600);
    await NodeFSP.appendFile(db, "tampered");
    await NodeAssert.rejects(
      restoreRegistryForReenrollment(f.backup, f.restored),
      /checksum|size/i,
    );
    await NodeAssert.rejects(NodeFSP.lstat(f.restored), { code: "ENOENT" });
  },
);
