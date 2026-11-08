import { describe, expect, it } from "vitest";
import { ApiError } from "../api/contracts";
import { isAbortError, messageFor } from "../api/errorMessage";
import { SaveCoordinatorError } from "../project/saveCoordinator";

function saveError(code: string, stage = "write", cause?: unknown) {
  return Object.assign(new Error("The platform did not prove whether the save commit completed.", { cause }), {
    name: "SaveCoordinatorError",
    code,
    stage,
  });
}

function filesystemError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { name: "FileSystemSourceError", code });
}

describe("save error messages", () => {
  it.each([
    ["SAVE_CANDIDATE_INVALID", "校验", "另存为"],
    ["SAVE_CANDIDATE_IDENTITY_MISMATCH", "不一致", "重新保存"],
    ["SAVE_REVISION_INVALID", "版本状态异常", "备份"],
    ["SAVE_TARGET_EXTERNALLY_MODIFIED", "外部修改", "另存为"],
    ["SAVE_TARGET_IDENTITY_CHANGED", "移动或更换", "重新选择"],
    ["SAVE_PERMISSION_REQUIRED", "未能取得", "允许读写"],
    ["SAVE_PERMISSION_DENIED", "拒绝或已撤销", "允许读写"],
    ["SAVE_TARGET_EXISTS", "同名文件", "更换文件名"],
    ["SAVE_TARGET_UNAVAILABLE", "无法访问", "重新选择"],
    ["SAVE_WRITE_UNSUPPORTED", "不支持", "另存为"],
    ["SAVE_TARGET_LOCKED", "被占用", "关闭其他程序"],
    ["SAVE_COMMIT_VERIFY_FAILED", "无法确认", "重新打开"],
    ["SAVE_RACE_DETECTED", "发生变化", "另存为"],
    ["SAVE_STALE_COMPLETION", "已过期", "检查最新修改"],
    ["SAVE_COMMIT_UNCERTAIN", "尚未确认", "备份"],
  ])("explains %s in Chinese with an actionable next step", (code, reason, action) => {
    const message = messageFor(saveError(code));
    expect(message).toContain(reason);
    expect(message).toContain(action);
    expect(message).not.toContain("SAVE_");
    expect(message).not.toContain("The platform");
  });

  it("shows the conflicting filename and explains the data-to-project alternative", () => {
    const message = messageFor(saveError("SAVE_TARGET_EXISTS", "write",
      filesystemError("NAME_TAKEN", "「我的地图.cugc」已存在。")));
    expect(message).toContain("我的地图.cugc");
    expect(message).toContain("更换文件名");
    expect(message).toContain("从 .data 导入");
    expect(message).toContain("可打开已有 .cugc 继续编辑");
  });

  it("recognizes nested permission errors without guessing that time or user activation caused them", () => {
    const message = messageFor(saveError("SAVE_COMMIT_UNCERTAIN", "write",
      filesystemError("DIRECTORY_CHANGED", "需要重新授权。", new DOMException("Opaque origin", "SecurityError"))));
    expect(message).toContain("未能取得目录的读写授权");
    expect(message).toContain("重新选择保存目录并允许读写");
    expect(message).not.toMatch(/超时|过期|耗时/);
  });

  it("uses concrete permission evidence inside a generic unavailable-target wrapper after writing", () => {
    const message = messageFor(saveError("SAVE_TARGET_UNAVAILABLE", "post-verify",
      filesystemError("DIRECTORY_CHANGED", "读取目录时授权失败。", new DOMException("Inactive document", "SecurityError"))));
    expect(message).toContain("文件写入步骤已完成");
    expect(message).toContain("尚未确认保存");
    expect(message).toContain("未能取得目录的读写授权");
    expect(message).not.toContain("已移动、删除");
  });

  it("retains unavailable-target details when there is no more specific structured cause", () => {
    const message = messageFor(saveError("SAVE_TARGET_UNAVAILABLE", "post-verify",
      filesystemError("DIRECTORY_CHANGED", "需要在点击后重新授权本地目录。")));
    expect(message).toContain("尚未确认保存");
    expect(message).toContain("详细原因：需要在点击后重新授权本地目录。");
  });

  it.each([
    ["WRITE_PERMISSION_REQUIRED", "未能取得"],
    ["WRITE_PERMISSION_DENIED", "拒绝或已撤销"],
    ["NAME_TAKEN", "同名文件"],
    ["DIRECTORY_CHANGED", "无法访问"],
    ["DIRECTORY_NOT_FOUND", "无法访问"],
    ["UNSUPPORTED", "不支持"],
  ])("can explain older generic save wrappers using the structured %s cause", (code, reason) => {
    expect(messageFor(saveError("SAVE_COMMIT_UNCERTAIN", "write", filesystemError(code, "底层原因"))))
      .toContain(reason);
  });

  it.each([
    new DOMException("Quota exceeded", "QuotaExceededError"),
    Object.assign(new Error("No space left"), { code: "ENOSPC" }),
    new Error("Wrapped native failure", { cause: Object.assign(new Error("Disk quota exceeded"), { code: "EDQUOT" }) }),
  ])("identifies structured storage exhaustion and gives a relevant action", (cause) => {
    const message = messageFor(saveError("SAVE_COMMIT_UNCERTAIN", "write", cause));
    expect(message).toContain("存储空间或浏览器存储配额不足");
    expect(message).toContain("释放空间");
    expect(message).not.toMatch(/未写入|原文件未改/);
  });

  it.each([
    ["SAVE_PERMISSION_DENIED", filesystemError("WRITE_PERMISSION_DENIED", "权限已撤销。")],
    ["SAVE_PERMISSION_REQUIRED", filesystemError("WRITE_PERMISSION_REQUIRED", "需要授权。")],
    ["SAVE_TARGET_UNAVAILABLE", filesystemError("DIRECTORY_CHANGED", "目录已更改。")],
    ["SAVE_CANDIDATE_INVALID", new Error("Readback archive is invalid")],
    ["SAVE_COMMIT_VERIFY_FAILED", undefined],
    ["SAVE_COMMIT_UNCERTAIN", new DOMException("Cannot read", "NotReadableError")],
  ])("preserves the completed write but unconfirmed readback for %s", (code, cause) => {
    const message = messageFor(saveError(code, "post-verify", cause));
    expect(message).toContain("文件写入步骤已完成");
    expect(message).toContain("回读确认失败");
    expect(message).toContain("尚未确认保存");
    expect(message).toContain("另存为");
    expect(message).not.toMatch(/尚未写入|未写入|原文件未改|待保存的项目/);
    if (code === "SAVE_CANDIDATE_INVALID") expect(message).toContain("回读的项目内容未通过校验");
  });

  it("does not assume a previous save was uncommitted when restart reconciliation fails", () => {
    const message = messageFor(saveError("SAVE_TARGET_UNAVAILABLE", "reconcile",
      filesystemError("DIRECTORY_CHANGED", "目录已更改。")));
    expect(message).toContain("上次保存结果仍无法确认");
    expect(message).not.toMatch(/未写入|原文件未改|写入步骤已完成/);
  });

  it("keeps the deepest unknown cause instead of the generic wrapper text", () => {
    const cause = new Error("Filesystem wrapper", { cause: new Error("Native I/O fault 492") });
    const message = messageFor(new SaveCoordinatorError(
      "SAVE_COMMIT_UNCERTAIN", "The platform did not prove whether the save commit completed.", "write", { cause },
    ));
    expect(message).toContain("保存结果尚未确认");
    expect(message).toContain("详细原因：Native I/O fault 492");
    expect(message).not.toContain("Filesystem wrapper");
    expect(message).not.toContain("The platform");
    expect(message).not.toMatch(/未写入|原文件未改/);
  });

  it("preserves an unknown string thrown by the platform", () => {
    const message = messageFor(saveError("SAVE_COMMIT_UNCERTAIN", "write",
      new Error("Platform wrapper", { cause: "Native write failed: device offline" })));
    expect(message).toContain("详细原因：Native write failed: device offline");
    expect(message).not.toContain("Platform wrapper");
  });

  it("does not infer a permission or space problem from arbitrary error text", () => {
    const message = messageFor(saveError("SAVE_COMMIT_UNCERTAIN", "write",
      new Error("permission denied; ENOSPC; SecurityError")));
    expect(message).toContain("保存结果尚未确认");
    expect(message).toContain("详细原因：permission denied; ENOSPC; SecurityError");
    expect(message).not.toContain("允许读写");
    expect(message).not.toContain("释放空间");
  });

  it("handles cyclic cause chains and retains their available diagnostic detail", () => {
    const cause = new Error("Native failure");
    const error = saveError("SAVE_COMMIT_UNCERTAIN", "write", cause);
    Object.assign(cause, { cause: error });
    expect(messageFor(error)).toContain("详细原因：Native failure");
  });

  it("gives future save error codes a safe fallback with their own detail", () => {
    expect(messageFor({ code: "SAVE_FUTURE_FAILURE", message: "New platform failure", stage: "write" }))
      .toContain("详细原因：New platform failure");
  });
});

describe("non-save error compatibility", () => {
  it("preserves explicit cancellation, including its existing detection behavior", () => {
    const cancellation = new DOMException("User cancelled", "AbortError");
    expect(isAbortError(cancellation)).toBe(true);
    expect(messageFor(cancellation)).toBe("操作已取消");
    expect(isAbortError({ name: "AbortError" })).toBe(false);
    expect(messageFor(saveError("SAVE_TARGET_LOCKED", "write", cancellation))).toContain("被占用");
  });

  it("preserves API and filesystem code/message formatting outside saves", () => {
    const api = new ApiError(409, { error: { code: "CONFLICT", message: "Existing resource" } });
    expect(messageFor(api)).toBe("CONFLICT: Existing resource");
    expect(messageFor(filesystemError("NAME_TAKEN", "「原文件」已存在。")))
      .toBe("NAME_TAKEN: 「原文件」已存在。");
    expect(messageFor({ code: "CUSTOM", message: "Custom message", cause: saveError("SAVE_PERMISSION_DENIED") }))
      .toBe("CUSTOM: Custom message");
  });

  it("preserves ordinary errors and unknown-value fallback", () => {
    expect(messageFor(new Error("Ordinary error"))).toBe("Ordinary error");
    expect(messageFor(null)).toBe("发生未知错误");
    expect(messageFor("Unknown value")).toBe("发生未知错误");
  });
});
