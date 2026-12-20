import type { ManualClock } from "../src/adapters/memory/index.js";
import {
  type ArchiveRef,
  asPinId,
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type UsageTelemetry,
} from "../src/core/index.js";

export interface CliResponderReply {
  readonly text: string;
  readonly usage?: UsageTelemetry;
}

export interface CliModelResponder<TWire> {
  respond(
    wire: TWire,
    userMessage: string,
  ): Promise<string | CliResponderReply>;
}

export interface CliControllerOptions<TWire> {
  readonly session: ContextSession<TWire>;
  readonly header: HarnessHeader;
  readonly responder: CliModelResponder<TWire>;
  readonly clock?: ManualClock;
}

export interface CliCommandResult {
  readonly output: string;
  readonly exit?: boolean;
}

const HELP_TEXT = [
  "cairn reference CLI commands:",
  "  /plan <text>                Set or update the Living Plan",
  "  /pin <text>                 Pin a decision mid-task (in-place in Zone 4)",
  "  /unpin <pinId>              Unpin an active pin",
  "  /lesson <text>              Add a token-capped Lesson",
  "  /close [stub line]          Close active task as completed (zero-summarization prune)",
  "  /abandon [stub line]        Close active task as abandoned",
  "  /restore <archiveRef>       Restore an archived task/turn/tool output into Zone 4",
  "  /compact                    Run Stage-1 masking + Stage-2 LLM compaction on Zone 4",
  "  /consolidate                Draft and commit consolidation over Zone 3 pins",
  "  /inspect                    Print read-only session HUD snapshot",
  "  /mode <strict|provisional|advisory|confirm>  Switch session approval or cold-cache mode",
  "  /sleep <minutes>            Advance mock clock (simulates cold-cache resume cliff)",
  "  /ack                        Retry last message acknowledging a ColdCacheConfirmation",
  "  /help                       Show this help message",
  "  /quit                       Exit CLI",
].join("\n");

export class CairnCliController<TWire> {
  private readonly session: ContextSession<TWire>;
  private readonly header: HarnessHeader;
  private readonly responder: CliModelResponder<TWire>;
  private readonly clock: ManualClock | undefined;
  private turnCounter = 0;
  private lastBlockedInput: string | null = null;

  constructor(options: CliControllerOptions<TWire>) {
    this.session = options.session;
    this.header = options.header;
    this.responder = options.responder;
    this.clock = options.clock;
    this.turnCounter = options.session.state.lastSeq;
  }

  private now(): number {
    return this.clock !== undefined ? this.clock.advance(1_000) : Date.now();
  }

  private nextTurnId(prefix: string): ReturnType<typeof asTurnId> {
    this.turnCounter += 1;
    return asTurnId(`${prefix}-${this.turnCounter}`);
  }

  async handleLine(rawLine: string): Promise<CliCommandResult> {
    const line = rawLine.trim();
    if (line.length === 0) {
      return { output: "" };
    }

    if (line === "/quit" || line === "/exit") {
      return { output: "Goodbye.", exit: true };
    }

    if (line === "/help") {
      return { output: HELP_TEXT };
    }

    if (line === "/inspect") {
      const snap = this.session.inspect();
      return {
        output: [
          `Session: ${String(snap.sessionId)} | Mode: ${snap.approvalMode}/${snap.coldCacheMode} | Events: ${snap.eventCount}`,
          `Active task: ${snap.activeTask?.taskId ?? "(none)"}${snap.activeTask?.title ? ` (${snap.activeTask.title})` : ""} | Total tasks: ${snap.taskCount}`,
          `Living Plan: ${snap.livingPlan ? `rev ${snap.livingPlan.revision} — ${snap.livingPlan.content}` : "(unset)"}`,
          `Pins: ${snap.consolidatedPins.length} consolidated (Zone 3), ${snap.inPlacePins.length} in-place (Zone 4)`,
          `Lessons: ${snap.activeLessons.length} | Stubs: ${snap.activeStubs.length} | Pending proposals: ${snap.pendingProposals.length}`,
          `Prefix FP: ${snap.lastPrefixFingerprint?.slice(0, 12) ?? "(none)"} | Model: ${snap.lastModelId ?? "(none)"}`,
        ].join("\n"),
      };
    }

    if (line.startsWith("/plan ")) {
      const content = line.slice("/plan ".length).trim();
      await this.session.updatePlan(content, "Updated via CLI /plan");
      return {
        output: `Living Plan updated to rev ${this.session.state.livingPlan?.revision}.`,
      };
    }

    if (line.startsWith("/pin ")) {
      const content = line.slice("/pin ".length).trim();
      const pinId = await this.session.pin({ kind: "verbatim", content });
      const placement = this.session.state.pins.get(pinId)?.placement;
      return { output: `Pinned ${pinId} (${placement}).` };
    }

    if (line.startsWith("/unpin ")) {
      const id = line.slice("/unpin ".length).trim();
      await this.session.unpin(asPinId(id), "Unpinned via CLI");
      return { output: `Unpinned ${id}.` };
    }

    if (line.startsWith("/lesson ")) {
      const content = line.slice("/lesson ".length).trim();
      const lessonId = await this.session.addLesson(content);
      return { output: `Added Lesson ${lessonId}.` };
    }

    if (line === "/close" || line.startsWith("/close ")) {
      const stubLine = line.slice("/close".length).trim();
      const res = await this.session.closeTask({
        outcome: "completed",
        ...(stubLine.length > 0 ? { stubLine } : {}),
      });
      await this.session.startTask();
      const stub = this.session.state.stubs.get(res.stubId);
      return {
        output: `Closed task -> stub ${res.stubId} (${stub?.archiveRefs[0] ?? ""}). Promoted ${res.promotedPinIds.length} pin(s) to Zone 3; Zone 4 reset.`,
      };
    }

    if (line === "/abandon" || line.startsWith("/abandon ")) {
      const stubLine = line.slice("/abandon".length).trim();
      const res = await this.session.closeTask({
        outcome: "abandoned",
        ...(stubLine.length > 0 ? { stubLine } : {}),
      });
      await this.session.startTask();
      return {
        output: `Abandoned task -> stub ${res.stubId}. Promoted ${res.promotedPinIds.length} pin(s); Zone 4 reset.`,
      };
    }

    if (line.startsWith("/restore ")) {
      const ref = line.slice("/restore ".length).trim() as ArchiveRef;
      const restoreId = await this.session.restore(ref);
      return { output: `Restored ${ref} into Zone 4 (${restoreId}).` };
    }

    if (line === "/compact") {
      const res = await this.session.compactWorkingMaterial({
        runStage1: true,
        runStage2: true,
      });
      return {
        output: `Compacted working material: masked ${res.stage1MaskedCount} tool output(s) (${res.stage1ReclaimedTokens} tok reclaimed), compacted ${res.stage2SpansCompacted} span(s).`,
      };
    }

    if (line === "/consolidate") {
      const res = await this.session.consolidatePins({ approved: true });
      return {
        output: res.committed
          ? `Consolidated ${res.diff.beforePins.length} pins -> ${res.mergedPinIds?.length ?? 0} merged pin(s).`
          : "Consolidation not committed.",
      };
    }

    if (line.startsWith("/mode ")) {
      const mode = line.slice("/mode ".length).trim();
      if (mode === "strict" || mode === "provisional") {
        await this.session.setApprovalMode(mode);
        return { output: `Approval mode set to ${mode}.` };
      }
      if (mode === "advisory" || mode === "confirm") {
        await this.session.setColdCacheMode(mode);
        return { output: `Cold-cache mode set to ${mode}.` };
      }
      return {
        output:
          "Unknown mode. Use: /mode strict | provisional | advisory | confirm",
      };
    }

    if (line.startsWith("/sleep ")) {
      if (this.clock === undefined) {
        return {
          output: "/sleep is only available in --mock clock mode.",
        };
      }
      const minutes = Number(line.slice("/sleep ".length).trim());
      if (!Number.isFinite(minutes) || minutes <= 0) {
        return { output: "Usage: /sleep <positive minutes>" };
      }
      this.clock.advance(minutes * 60 * 1_000);
      return { output: `Simulated ${minutes} minute(s) idle.` };
    }

    if (line === "/ack") {
      if (this.lastBlockedInput === null) {
        return { output: "No pending cold-cache prompt to acknowledge." };
      }
      const retryText = this.lastBlockedInput;
      this.lastBlockedInput = null;
      return this.sendUserMessage(retryText, true);
    }

    if (line.startsWith("/")) {
      return { output: `Unknown command "${line}". Type /help for commands.` };
    }

    return this.sendUserMessage(line, false);
  }

  private async sendUserMessage(
    text: string,
    acknowledgeColdCache: boolean,
  ): Promise<CliCommandResult> {
    const prep = await this.session.prepareRequest(
      this.header,
      [{ kind: "text", text }],
      { acknowledgeColdCache },
    );

    if (prep.status === "blocked") {
      if (prep.reason.kind === "ColdCacheConfirmation") {
        this.lastBlockedInput = text;
        return {
          output: `[BLOCKED — ColdCacheConfirmation] ${prep.reason.message}\nRun /close to prune stale working material, or /ack to send anyway.`,
        };
      }
      return {
        output: `[BLOCKED — BudgetConflict (${prep.reason.cause})] ${prep.reason.message}`,
      };
    }

    const lines: string[] = [];
    for (const adv of prep.advisories) {
      lines.push(`[Advisory: ${adv.kind}] ${adv.message}`);
    }

    const rawReply = await this.responder.respond(prep.serialized, text);
    const replyText = typeof rawReply === "string" ? rawReply : rawReply.text;
    const recordedReplyText =
      replyText.trim().length > 0 ? replyText : "(empty model response)";
    const replyUsage: UsageTelemetry =
      typeof rawReply === "string" || rawReply.usage === undefined
        ? {
            inputTokens: prep.telemetry.zoneTokens.totalInput,
            outputTokens: Math.ceil(recordedReplyText.length / 4),
          }
        : rawReply.usage;

    await this.session.recordTurn({
      kind: "user_turn",
      turnId: this.nextTurnId("u"),
      content: [{ kind: "text", text }],
      timestamp: this.now(),
    });
    await this.session.recordResponse(
      {
        kind: "assistant_turn",
        turnId: this.nextTurnId("a"),
        content: [{ kind: "text", text: recordedReplyText }],
        timestamp: this.now(),
      },
      replyUsage,
    );

    const z = prep.telemetry.zoneTokens;
    lines.push(`assistant> ${replyText}`);
    const cacheInfo =
      replyUsage.cacheReadTokens !== undefined
        ? ` | cacheRead=${replyUsage.cacheReadTokens}`
        : "";
    lines.push(
      `[cairn] fp=${prep.telemetry.prefixFingerprint.slice(0, 10)} | Z1=${z.zone1Header} Z2=${z.zone2LivingPlan} Z3=${z.zone3Survivors} Z4=${z.zone4WorkingMaterial} total=${z.totalInput} tok${cacheInfo}`,
    );
    return { output: lines.join("\n") };
  }
}
