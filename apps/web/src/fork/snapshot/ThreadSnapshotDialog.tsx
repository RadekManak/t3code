import { useAtomValue } from "@effect/atom-react";
import {
  ThreadSnapshotDocument,
  type ThreadSnapshotDraft,
  type ThreadSnapshotFinding,
  type ThreadSnapshotFindingKind,
  type ThreadSnapshotPublished,
} from "@t3tools/contracts/threadSnapshot";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveSnapshotText, type SnapshotJson } from "@t3tools/shared/fork/threadSnapshot";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, plural, part, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../../components/DialogWindow";
import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { MiddleTruncate } from "../../components/ui/middle-truncate";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Spinner } from "../../components/ui/spinner";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import { canShareSnapshotAtom, threadSnapshotEnvironment } from "./threadSnapshots";
import {
  excludedRunIds,
  formatSnapshotBytes,
  INITIAL_SNAPSHOT_CHOICES,
  previewSnapshot,
  setMembers,
  snapshotTurns,
  snapshotValueGroups,
  type SnapshotChoices,
  type SnapshotTurn,
  type SnapshotValueGroup,
} from "./threadSnapshotDialog.logic";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
  threadSnapshotDialog,
} from "./threadSnapshotDialogState";
import {
  refreshSnapshotLists,
  SnapshotRowActions,
  snapshotFailure,
  useDescribeSnapshot,
  useRevokeSnapshots,
  useSnapshotLinks,
  useSnapshotList,
} from "./threadSnapshotShared";
import { SnapshotHighlightStyle, useSnapshotHighlights } from "./viewer/snapshotHighlights";
import { previewSpans, stripSnapshotDecoration } from "./viewer/snapshotSpans";
import { SnapshotTimeline } from "./viewer/SnapshotTimeline";

export function ThreadSnapshotDialogHost() {
  const request = useAtomValue(threadSnapshotDialog.atom);
  if (request === null) return null;
  const close = () => threadSnapshotDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadSnapshotDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

type Phase =
  | { readonly status: "preparing" }
  | { readonly status: "review" | "publishing"; readonly draft: ThreadSnapshotDraft }
  | { readonly status: "published"; readonly snapshot: ThreadSnapshotPublished }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly draft: ThreadSnapshotDraft | null;
    };

function ThreadSnapshotDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const canShare = useAtomValue(canShareSnapshotAtom(environmentId));
  // Reading files for a snapshot is a filesystem read, which a session can lack.
  const canReadFiles = useAtomValue(
    threadSnapshotEnvironment.prepare.permissionAtom(environmentId, {
      threadId,
      includeToolOutput: false,
      includeFiles: ["/"],
    }),
  );
  const prepare = useAtomCommand(threadSnapshotEnvironment.prepare, { reportFailure: false });
  const publish = useAtomCommand(threadSnapshotEnvironment.publish, { reportFailure: false });
  const [phase, setPhase] = useState<Phase>({ status: "preparing" });
  const [choices, setChoices] = useState<SnapshotChoices>(INITIAL_SNAPSHOT_CHOICES);
  const [refreshing, setRefreshing] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const latestRequest = useRef(0);

  const runPrepare = useStableCallback(
    async (next: Pick<SnapshotChoices, "includeToolOutput" | "includeFiles">) => {
      const request = ++latestRequest.current;
      const draft = phase.status === "review" ? phase.draft : null;
      setRefreshing(true);
      const result = await prepare({
        environmentId,
        input: {
          threadId,
          includeToolOutput: next.includeToolOutput,
          includeFiles: next.includeFiles
            ? (draft?.candidateFiles.map((file) => file.path) ?? [])
            : [],
        },
      });
      if (request !== latestRequest.current) return;
      setRefreshing(false);
      if (result._tag === "Success") {
        setPhase({ status: "review", draft: result.value });
        return;
      }
      const failure = snapshotFailure(result);
      if (failure === null) return;
      setPhase({
        status: "failed",
        message: failure.message ?? m(msg`The thread could not be prepared.`),
        draft: null,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the sheet asks the server for a draft once
  useEffect(() => {
    void runPrepare(INITIAL_SNAPSHOT_CHOICES);
  }, [runPrepare]);

  const changeCapture = (key: "includeToolOutput" | "includeFiles", value: boolean) => {
    const next = { ...choices, [key]: value };
    setChoices(next);
    void runPrepare(next);
  };

  const startPublish = async (draft: ThreadSnapshotDraft, excludeRunIds: ReadonlySet<string>) => {
    setPhase({ status: "publishing", draft });
    const result = await publish({
      environmentId,
      input: {
        draftId: draft.draftId,
        unmaskIds: [...choices.visible],
        includeReasoning: choices.includeReasoning,
        includePlans: choices.includePlans,
        excludeRunIds: [...excludeRunIds],
      },
    });
    if (result._tag === "Success") {
      setPhase({ status: "published", snapshot: result.value });
      refreshSnapshotLists();
      return;
    }
    const failure = snapshotFailure(result);
    setPhase({
      status: "failed",
      message: failure?.message ?? m(msg`Publishing was interrupted.`),
      draft: failure?.reason === "draft_unavailable" ? null : draft,
    });
  };

  const busy = phase.status === "publishing";
  const published = phase.status === "published";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup
        className={published || phase.status === "failed" ? "max-w-lg" : "h-full max-w-6xl"}
      >
        <SnapshotHighlightStyle />
        <DialogHeader>
          <DialogTitle>
            {published ? <T>Read-only link ready</T> : <T>Share as HTML</T>}
          </DialogTitle>
          <DialogDescription>
            {published ? (
              <T>Anyone with the link can read this copy of the thread until you revoke it.</T>
            ) : (
              <T>
                A fixed copy of this thread that anyone with the link can read. Later messages are
                not added.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        {phase.status === "preparing" ? (
          <DialogPanel>
            <div className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" tone="muted" />
              <T>Reading the thread and checking it for sensitive values…</T>
            </div>
          </DialogPanel>
        ) : null}
        {phase.status === "review" || phase.status === "publishing" ? (
          <ReviewSheet
            threadRef={threadRef}
            draft={phase.draft}
            choices={choices}
            setChoices={setChoices}
            changeCapture={changeCapture}
            canReadFiles={canReadFiles}
            refreshing={refreshing}
            locked={busy}
            acknowledged={acknowledged}
            setAcknowledged={setAcknowledged}
            canPublish={canShare}
            onCancel={onClose}
            onPublish={(excluded) => void startPublish(phase.draft, excluded)}
          />
        ) : null}
        {phase.status === "published" ? (
          <Receipt threadRef={threadRef} snapshot={phase.snapshot} onClose={onClose} />
        ) : null}
        {phase.status === "failed" ? (
          <>
            <DialogPanel>
              <Alert variant="error">
                <AlertTitle>
                  <T>Something went wrong</T>
                </AlertTitle>
                <AlertDescription>{phase.message}</AlertDescription>
              </Alert>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={onClose}>
                <T context="button that closes the dialog">Close</T>
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  if (phase.draft !== null) {
                    setPhase({ status: "review", draft: phase.draft });
                    return;
                  }
                  setPhase({ status: "preparing" });
                  void runPrepare(choices);
                }}
              >
                {phase.draft === null ? <T>Try again</T> : <T>Back</T>}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

const decodeDocument = Schema.decodeUnknownSync(Schema.toCodecJson(ThreadSnapshotDocument));

function ReviewSheet({
  threadRef,
  draft,
  choices,
  setChoices,
  changeCapture,
  canReadFiles,
  refreshing,
  locked,
  acknowledged,
  setAcknowledged,
  canPublish,
  onCancel,
  onPublish,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draft: ThreadSnapshotDraft;
  readonly choices: SnapshotChoices;
  readonly setChoices: (next: SnapshotChoices) => void;
  readonly changeCapture: (key: "includeToolOutput" | "includeFiles", value: boolean) => void;
  readonly canReadFiles: boolean;
  readonly refreshing: boolean;
  readonly locked: boolean;
  readonly acknowledged: boolean;
  readonly setAcknowledged: (value: boolean) => void;
  readonly canPublish: boolean;
  readonly onCancel: () => void;
  readonly onPublish: (excludeRunIds: ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  const json = JSON.parse(draft.document) as SnapshotJson;
  const turns = snapshotTurns(json, draft.variants, choices.visible);
  const excluded = excludedRunIds(turns, choices);
  const preview = previewSnapshot({
    document: json,
    variants: draft.variants,
    assetBytes: draft.assetBytes,
    choices,
    excludeRunIds: excluded,
  });
  const groups = snapshotValueGroups(draft.findings, preview.counts);
  const hiddenCount = groups.reduce(
    (sum, group) =>
      sum + group.values.filter(({ finding }) => !choices.visible.has(finding.id)).length,
    0,
  );
  const unscanned = draft.credentialScan === "unavailable";
  const keptTurns = turns.length - excluded.size;

  const setVisible = async (findings: ReadonlyArray<ThreadSnapshotFinding>, visible: boolean) => {
    const revealsSecret =
      visible &&
      findings.some((finding) => finding.kind === "credential" && !choices.visible.has(finding.id));
    if (revealsSecret) {
      const confirmed =
        (await readLocalApi()
          ?.dialogs.confirm(
            gt`Show this secret in the link? Anyone who opens the link can read and use it.`,
            { variant: "destructive" },
          )
          .catch(() => false)) ?? false;
      if (!confirmed) return;
    }
    setChoices({
      ...choices,
      visible: setMembers(
        choices.visible,
        findings.map((finding) => finding.id),
        visible,
      ),
    });
  };

  const toggleVariant = (variantIndex: number) => {
    const variant = draft.variants[variantIndex];
    const finding = draft.findings.find((entry) => entry.id === variant?.findingId);
    if (finding && !locked) void setVisible([finding], !choices.visible.has(finding.id));
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col border-t max-md:overflow-y-auto md:flex-row">
        <PreviewPane
          threadRef={threadRef}
          draft={draft}
          json={json}
          document={preview.document}
          visible={choices.visible}
          refreshing={refreshing}
          onToggle={toggleVariant}
        />
        <div className="flex shrink-0 flex-col gap-4 p-4 max-md:order-first md:w-80 md:overflow-y-auto md:border-s">
          {unscanned ? (
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertTitle>
                <T>Secrets were not checked</T>
              </AlertTitle>
              <AlertDescription>
                <p>
                  <T>
                    No credential scanner could run, so API keys and tokens in this thread were not
                    looked for.
                  </T>
                </p>
                <label className="mt-2 flex items-center gap-2">
                  <Checkbox
                    checked={acknowledged}
                    disabled={locked}
                    onCheckedChange={(value) => setAcknowledged(value)}
                  />
                  <span>
                    <T>Publish without a secret scan</T>
                  </span>
                </label>
              </AlertDescription>
            </Alert>
          ) : null}
          <ContentSwitches
            draft={draft}
            choices={choices}
            setChoices={setChoices}
            changeCapture={changeCapture}
            canReadFiles={canReadFiles}
            locked={locked || refreshing}
          />
          {turns.length > 1 ? (
            <TurnsGroup
              turns={turns}
              choices={choices}
              setChoices={setChoices}
              excluded={excluded}
              locked={locked}
            />
          ) : null}
          {groups.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              {unscanned ? (
                <T>No paths, addresses or emails were found.</T>
              ) : (
                <T>Nothing sensitive was found.</T>
              )}
            </p>
          ) : (
            groups.map((group) => (
              <ValueGroup
                key={group.kind}
                group={group}
                visible={choices.visible}
                locked={locked}
                onChange={(findings, visible) => void setVisible(findings, visible)}
              />
            ))
          )}
        </div>
      </div>
      <DialogFooter className="items-center">
        <p className="text-muted-foreground text-xs tabular-nums sm:mr-auto">
          {[
            gt`About ${{ size: formatSnapshotBytes(preview.bytes) }}`,
            gt`${plural({ count: hiddenCount }, { one: part`${{ count: hiddenCount }} value hidden`, other: part`${{ count: hiddenCount }} values hidden` })}`,
            turns.length > 0
              ? gt`${{ kept: keptTurns }} of ${{ total: turns.length }} turns`
              : null,
          ]
            .filter((entry) => entry !== null)
            .join(" · ")}
        </p>
        <Button variant="outline" size="sm" disabled={locked} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          disabled={
            !canPublish || locked || refreshing || keptTurns === 0 || (unscanned && !acknowledged)
          }
          onClick={() => onPublish(excluded)}
        >
          {locked ? <T>Publishing…</T> : <T>Publish link</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function PreviewPane({
  threadRef,
  draft,
  json,
  document,
  visible,
  refreshing,
  onToggle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draft: ThreadSnapshotDraft;
  readonly json: SnapshotJson;
  readonly document: SnapshotJson;
  readonly visible: ReadonlySet<string>;
  readonly refreshing: boolean;
  readonly onToggle: (variantIndex: number) => void;
}) {
  const gt = useGT();
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useSnapshotHighlights(container, (text) => previewSpans(text, draft.variants, visible), onToggle);
  const decoded = (() => {
    try {
      return { doc: decodeDocument(document) } as const;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) } as const;
    }
  })();
  const urls = usePreviewAssetUrls(threadRef, draft, json, visible);
  return (
    <div
      ref={setContainer}
      className="relative flex min-h-[60vh] min-w-0 flex-1 flex-col md:min-h-0"
      aria-label={gt`Preview of the read-only page`}
    >
      {"error" in decoded ? (
        <p className="m-auto max-w-sm p-6 text-center text-muted-foreground text-sm">
          {decoded.error}
        </p>
      ) : (
        <SnapshotTimeline
          doc={decoded.doc}
          threadKey="snapshot-preview"
          attachmentUrl={urls.attachment}
          hostImageUrl={urls.hostImage}
        />
      )}
      {refreshing ? (
        <div className="absolute inset-0 flex items-center justify-center bg-background/60">
          <Spinner size="sm" tone="muted" />
        </div>
      ) : null}
    </div>
  );
}

/** The draft leaves image bytes out, so the preview shows them from this server instead. */
function usePreviewAssetUrls(
  threadRef: ScopedThreadRef,
  draft: ThreadSnapshotDraft,
  json: SnapshotJson,
  visible: ReadonlySet<string>,
) {
  const isRecord = (value: SnapshotJson | undefined) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const section = (name: "attachments" | "media") => {
    if (!isRecord(json)) return [];
    const value = (json as { readonly [key: string]: SnapshotJson })[name];
    return isRecord(value) ? Object.keys(value as object) : [];
  };
  const attachmentIds = section("attachments");
  const allFindings = new Set(draft.findings.map((finding) => finding.id));
  const media = section("media").map((key) => ({
    key,
    path: resolveSnapshotText(key, draft.variants, allFindings),
  }));
  const attachmentUrls = useAssetUrls(
    threadRef.environmentId,
    attachmentIds.map((attachmentId) => ({ _tag: "attachment" as const, attachmentId })),
  );
  const mediaUrls = useAssetUrls(
    threadRef.environmentId,
    media.map(({ path }) => ({
      _tag: "media-file" as const,
      threadId: threadRef.threadId,
      path,
    })),
  );
  const byAttachment = new Map(attachmentIds.map((id, index) => [id, attachmentUrls[index]]));
  const byPath = new Map(
    media.map(({ key }, index) => [
      resolveSnapshotText(key, draft.variants, visible),
      mediaUrls[index],
    ]),
  );
  return {
    attachment: (attachmentId: string) => byAttachment.get(attachmentId) ?? undefined,
    hostImage: (path: string) => byPath.get(stripSnapshotDecoration(path)) ?? "",
  };
}

function ContentSwitches({
  draft,
  choices,
  setChoices,
  changeCapture,
  canReadFiles,
  locked,
}: {
  readonly draft: ThreadSnapshotDraft;
  readonly choices: SnapshotChoices;
  readonly setChoices: (next: SnapshotChoices) => void;
  readonly changeCapture: (key: "includeToolOutput" | "includeFiles", value: boolean) => void;
  readonly canReadFiles: boolean;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const fileCount = draft.candidateFiles.length;
  const fileBytes = draft.candidateFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  return (
    <section className="flex flex-col gap-3">
      <h3 className="font-medium text-sm">
        <T>Include</T>
      </h3>
      <SwitchRow
        title={gt`Tool output`}
        description={gt`Command output, search results and rendered pages.`}
        checked={choices.includeToolOutput}
        disabled={locked}
        onChange={(value) => changeCapture("includeToolOutput", value)}
      />
      <SwitchRow
        title={gt`Referenced files`}
        description={
          fileCount === 0
            ? gt`The thread names no files on this machine.`
            : !canReadFiles
              ? gt`This connection cannot read files.`
              : gt`The full text of ${plural({ count: fileCount }, { one: part`${{ count: fileCount }} file`, other: part`${{ count: fileCount }} files` })} the thread names, ${{ size: formatSnapshotBytes(fileBytes) }}.`
        }
        checked={choices.includeFiles}
        disabled={locked || fileCount === 0 || !canReadFiles}
        onChange={(value) => changeCapture("includeFiles", value)}
      />
      <SwitchRow
        title={gt`Reasoning`}
        description={gt`The agent's reasoning text.`}
        checked={choices.includeReasoning}
        disabled={locked}
        onChange={(value) => setChoices({ ...choices, includeReasoning: value })}
      />
      <SwitchRow
        title={gt`Plans`}
        description={gt`Proposed plans and todo lists.`}
        checked={choices.includePlans}
        disabled={locked}
        onChange={(value) => setChoices({ ...choices, includePlans: value })}
      />
    </section>
  );
}

function SwitchRow({
  title,
  description,
  checked,
  disabled,
  onChange,
}: {
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-3">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm">{title}</span>
        <span className="text-muted-foreground text-xs">{description}</span>
      </span>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </label>
  );
}

function RailGroup({
  title,
  summary,
  action,
  defaultOpen,
  children,
}: {
  readonly title: string;
  readonly summary: ReactNode;
  readonly action?: ReactNode;
  readonly defaultOpen: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <section className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <CollapsibleTrigger
            render={
              <Button variant="ghost" size="xs" className="-ms-1.5 min-w-0 flex-1 justify-start" />
            }
          >
            {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
            <span className="truncate font-medium">{title}</span>
            <span className="truncate font-normal text-muted-foreground">{summary}</span>
          </CollapsibleTrigger>
          {action}
        </div>
        <CollapsiblePanel>{children}</CollapsiblePanel>
      </section>
    </Collapsible>
  );
}

function TurnsGroup({
  turns,
  choices,
  setChoices,
  excluded,
  locked,
}: {
  readonly turns: ReadonlyArray<SnapshotTurn>;
  readonly choices: SnapshotChoices;
  readonly setChoices: (next: SnapshotChoices) => void;
  readonly excluded: ReadonlySet<string>;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const start = choices.range?.start ?? 0;
  const end = choices.range?.end ?? turns.length - 1;
  const label = (turn: SnapshotTurn, index: number) =>
    `${index + 1}. ${turn.text || gt`(no text)`}`;
  const setRange = (nextStart: number, nextEnd: number) =>
    setChoices({
      ...choices,
      range:
        nextStart === 0 && nextEnd === turns.length - 1
          ? null
          : { start: nextStart, end: Math.max(nextStart, nextEnd) },
    });
  const bound = (value: number, onChange: (index: number) => void, ariaLabel: string) => (
    <Select
      value={String(value)}
      disabled={locked}
      onValueChange={(next) => {
        if (next !== null) onChange(Number(next));
      }}
    >
      <SelectTrigger size="sm" className="w-full min-w-0" aria-label={ariaLabel}>
        <SelectValue>
          <span className="truncate">{label(turns[value]!, value)}</span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {turns.map((turn, index) => (
          <SelectItem key={turn.runId} value={String(index)}>
            <span className="block max-w-72 truncate">{label(turn, index)}</span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
  return (
    <RailGroup
      title={gt`Turns`}
      summary={
        excluded.size === 0
          ? gt`All ${{ count: turns.length }}`
          : gt`${{ kept: turns.length - excluded.size }} of ${{ total: turns.length }}`
      }
      defaultOpen={false}
    >
      <div className="flex flex-col gap-2 pt-1">
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1.5 text-xs">
          <span className="text-muted-foreground">
            <T context="first turn of the range">From</T>
          </span>
          {bound(start, (index) => setRange(index, Math.max(index, end)), gt`First turn`)}
          <span className="text-muted-foreground">
            <T context="last turn of the range">To</T>
          </span>
          {bound(end, (index) => setRange(Math.min(start, index), index), gt`Last turn`)}
        </div>
        <ul className="flex max-h-60 flex-col overflow-y-auto rounded-lg border">
          {turns.map((turn, index) => {
            const inRange = index >= start && index <= end;
            return (
              <li key={turn.runId} className="border-b last:border-b-0">
                <label className="flex items-center gap-2 px-2 py-1.5 text-xs">
                  <Checkbox
                    checked={inRange && !choices.skipped.has(turn.runId)}
                    disabled={locked || !inRange}
                    aria-label={gt`Keep turn ${{ number: index + 1 }}`}
                    onCheckedChange={(kept) =>
                      setChoices({
                        ...choices,
                        skipped: setMembers(choices.skipped, [turn.runId], !kept),
                      })
                    }
                  />
                  <span className={inRange ? "truncate" : "truncate text-muted-foreground"}>
                    {label(turn, index)}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </div>
    </RailGroup>
  );
}

const KIND_LABELS = {
  credential: msg("Secrets"),
  path: msg("Paths"),
  email: msg("Email addresses"),
  ip: msg("IP addresses"),
  hostname: msg("Machine and user names"),
} satisfies Record<ThreadSnapshotFindingKind, unknown>;

const RULE_LABELS: Readonly<Record<string, string>> = {
  "workspace-root": msg("Project root → relative"),
  "home-directory": msg("Home → ~"),
  "os-username": msg("User name"),
  "machine-hostname": msg("This machine"),
  "tailnet-hostname": msg("Tailnet name"),
};

const ROWS_SHOWN = 50;

function ValueGroup({
  group,
  visible,
  locked,
  onChange,
}: {
  readonly group: SnapshotValueGroup;
  readonly visible: ReadonlySet<string>;
  readonly locked: boolean;
  readonly onChange: (findings: ReadonlyArray<ThreadSnapshotFinding>, visible: boolean) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [all, setAll] = useState(false);
  const findings = group.values.map(({ finding }) => finding);
  const shown = findings.filter((finding) => visible.has(finding.id)).length;
  const state = shown === 0 ? "hidden" : shown === findings.length ? "visible" : "mixed";
  const rows = all ? group.values : group.values.slice(0, ROWS_SHOWN);
  const rules = [...new Set(findings.map((finding) => finding.rule))]
    .flatMap((rule) => (RULE_LABELS[rule] ? [m(RULE_LABELS[rule])] : []))
    .join(" · ");
  return (
    <RailGroup
      title={m(KIND_LABELS[group.kind])}
      summary={
        <Badge variant="secondary" size="sm">
          {findings.length}
        </Badge>
      }
      defaultOpen={group.kind === "credential" || group.values.length <= 5}
      action={
        <VisibilityButton
          state={state}
          disabled={locked}
          label={m(KIND_LABELS[group.kind])}
          onClick={() => onChange(findings, state === "hidden")}
        />
      }
    >
      {rules === "" ? null : <p className="px-1 pb-1 text-muted-foreground text-xs">{rules}</p>}
      <ul className="flex flex-col">
        {rows.map(({ finding, count }) => (
          <li key={finding.id} className="flex items-center gap-2 py-0.5 ps-1">
            <span className="flex min-w-0 flex-1 font-mono text-xs">
              <MiddleTruncate value={finding.label} />
            </span>
            {count > 1 ? (
              <span className="shrink-0 text-muted-foreground text-xs tabular-nums">×{count}</span>
            ) : null}
            <VisibilityButton
              state={visible.has(finding.id) ? "visible" : "hidden"}
              disabled={locked}
              label={finding.label}
              onClick={() => onChange([finding], !visible.has(finding.id))}
            />
          </li>
        ))}
      </ul>
      {rows.length < group.values.length ? (
        <Button size="xs" variant="ghost-muted" onClick={() => setAll(true)}>
          {gt`Show ${{ count: group.values.length - rows.length }} more`}
        </Button>
      ) : null}
    </RailGroup>
  );
}

/** States what viewers get, not what a click does: Hidden, Visible, or a mix. */
function VisibilityButton({
  state,
  disabled,
  label,
  onClick,
}: {
  readonly state: "hidden" | "visible" | "mixed";
  readonly disabled: boolean;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs"
      variant={state === "hidden" ? "ghost-muted" : "outline"}
      className="w-22 shrink-0 justify-start"
      disabled={disabled}
      aria-pressed={state === "visible"}
      aria-label={
        state === "hidden"
          ? gt`${{ label }} is hidden`
          : state === "visible"
            ? gt`${{ label }} is visible`
            : gt`Some ${{ label }} are visible`
      }
      onClick={onClick}
    >
      {state === "hidden" ? <EyeOffIcon /> : <EyeIcon />}
      {state === "hidden" ? (
        <T context="a value viewers cannot see">Hidden</T>
      ) : state === "visible" ? (
        <T context="a value viewers can see">Visible</T>
      ) : (
        <T context="some values visible, some hidden">Mixed</T>
      )}
    </Button>
  );
}

function Receipt({
  threadRef,
  snapshot,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: ThreadSnapshotPublished;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId } = threadRef;
  const linkFor = useSnapshotLinks(environmentId);
  const link = linkFor(snapshot.path);
  const list = useSnapshotList(environmentId, threadRef.threadId);
  const earlier = list.snapshots.filter((entry) => entry.code !== snapshot.code);
  const { revoking, revoke } = useRevokeSnapshots(environmentId);
  const describe = useDescribeSnapshot();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "read-only link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the read-only link."),
      failureMessage: msg("Failed to copy the read-only link to the clipboard."),
    },
  });
  const manage = () => {
    appAtomRegistry.set(sharedSnapshotsThreadFilterAtom, threadRef);
    onClose();
    void navigate({ to: "/settings/archived", hash: SHARED_SNAPSHOTS_SECTION_ID });
  };
  const revokeThis = async () => {
    if (await revoke([snapshot])) {
      toastManager.add({ type: "success", title: gt`Read-only link revoked` });
      onClose();
    }
  };
  return (
    <>
      <DialogPanel>
        {link === null ? (
          <p className="text-muted-foreground text-sm">
            <T>
              Its link could not be built. This server serves it at <Var>{snapshot.path}</Var>.
            </T>
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Input
                readOnly
                aria-label={gt`Read-only link`}
                value={link.url}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button size="sm" variant="outline" onClick={() => copyToClipboard(link.url)}>
                {isCopied ? <CheckIcon /> : <CopyIcon />}
                {isCopied ? gt`Copied` : gt`Copy link`}
              </Button>
            </div>
            {link.viaConnect ? null : (
              <p className="text-muted-foreground text-xs">
                <T>
                  This link uses this server&apos;s own address, so only people who can reach this
                  server can open it. Link the server to T3 Connect for a public address.
                </T>
              </p>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={link === null}
            onClick={() => link && void readLocalApi()?.shell.openExternal(link.downloadUrl)}
          >
            <DownloadIcon />
            <T>Download HTML</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={revoking.has(snapshot.code)}
            onClick={() => void revokeThis()}
          >
            <T context="verb, ends the read-only link">Revoke</T>
          </Button>
        </div>
        {earlier.length > 0 ? (
          <section className="flex flex-col gap-2">
            <h3 className="font-medium text-sm">
              <T>Earlier links to this thread</T>
            </h3>
            <ul className="divide-y rounded-lg border">
              {earlier.map((entry) => (
                <li key={entry.code} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 truncate text-muted-foreground text-xs">
                    {describe(entry)}
                  </span>
                  <SnapshotRowActions
                    snapshot={entry}
                    linkFor={linkFor}
                    revoking={revoking.has(entry.code)}
                    onRevoke={() => void revoke([entry])}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="link" size="sm" className="sm:mr-auto" onClick={manage}>
          <T>Manage in Settings</T>
          <ArrowRightIcon />
        </Button>
        <Button size="sm" onClick={onClose}>
          <T context="button that closes the dialog">Done</T>
        </Button>
      </DialogFooter>
    </>
  );
}
