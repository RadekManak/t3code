import { useAtomValue } from "@effect/atom-react";
import {
  GuideSnapshotDocument,
  type GuideSnapshotDraft,
  type GuideSnapshotPublished,
} from "@t3tools/contracts/guideSnapshot";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestRef } from "@t3tools/contracts/pullRequest";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, plural, part, T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../../components/DialogWindow";
import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Spinner } from "../../components/ui/spinner";
import { GuideSnapshotTour } from "./GuideSnapshotTour";
import {
  canShareGuideAtom,
  closeGuideSnapshotDialog,
  guideSnapshotDialogAtom,
  guideSnapshotEnvironment,
} from "./guideSnapshots";
import { formatSnapshotBytes } from "./threadSnapshotDialog.logic";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
} from "./threadSnapshotDialogState";
import {
  refreshSnapshotLists,
  SnapshotLinkReceipt,
  snapshotFailure,
  useGuideSnapshotList,
} from "./threadSnapshotShared";

export function GuideSnapshotDialogHost() {
  const request = useAtomValue(guideSnapshotDialogAtom);
  if (request === null) return null;
  const close = () => closeGuideSnapshotDialog(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <GuideSnapshotDialog
        environmentId={request.environmentId}
        reference={request.reference}
        onClose={close}
      />
    </DialogWindow>
  );
}

const decodeDocument = Schema.decodeUnknownSync(Schema.toCodecJson(GuideSnapshotDocument));

type Phase =
  | { readonly status: "preparing" }
  | {
      readonly status: "review" | "publishing";
      readonly draft: GuideSnapshotDraft;
      readonly document: GuideSnapshotDocument;
    }
  | { readonly status: "published"; readonly snapshot: GuideSnapshotPublished }
  | { readonly status: "failed"; readonly message: string };

function GuideSnapshotDialog({
  environmentId,
  reference,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const canShare = useAtomValue(canShareGuideAtom(environmentId));
  const prepare = useAtomCommand(guideSnapshotEnvironment.prepare, { reportFailure: false });
  const publish = useAtomCommand(guideSnapshotEnvironment.publish, { reportFailure: false });
  const [phase, setPhase] = useState<Phase>({ status: "preparing" });

  const runPrepare = useStableCallback(async () => {
    setPhase({ status: "preparing" });
    const result = await prepare({ environmentId, input: reference });
    if (result._tag === "Success") {
      try {
        const document = decodeDocument(JSON.parse(result.value.document));
        setPhase({ status: "review", draft: result.value, document });
      } catch {
        setPhase({ status: "failed", message: m(msg`The guide could not be prepared.`) });
      }
      return;
    }
    const failure = snapshotFailure(result);
    if (failure === null) return;
    setPhase({
      status: "failed",
      message: failure.message ?? m(msg`The guide could not be prepared.`),
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the dialog asks the server for a draft once
  useEffect(() => {
    void runPrepare();
  }, [runPrepare]);

  const startPublish = async (draft: GuideSnapshotDraft, document: GuideSnapshotDocument) => {
    setPhase({ status: "publishing", draft, document });
    const result = await publish({ environmentId, input: { draftId: draft.draftId } });
    if (result._tag === "Success") {
      setPhase({ status: "published", snapshot: result.value });
      refreshSnapshotLists();
      return;
    }
    setPhase({
      status: "failed",
      message: snapshotFailure(result)?.message ?? m(msg`Publishing was interrupted.`),
    });
  };

  const busy = phase.status === "publishing";
  const reviewing = phase.status === "review" || phase.status === "publishing";
  const published = phase.status === "published";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className={reviewing ? "h-full max-w-6xl" : "max-w-lg"}>
        <DialogHeader>
          <DialogTitle>
            {published ? <T>Read-only link ready</T> : <T>Share guide as HTML</T>}
          </DialogTitle>
          <DialogDescription>
            {published ? (
              <T>Anyone with the link can read this copy of the guide until you revoke it.</T>
            ) : (
              <T>
                A fixed copy of this guide that anyone with the link can read. Rewriting the guide
                later does not change it.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        {phase.status === "preparing" ? (
          <DialogPanel>
            <div className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" tone="muted" />
              <T>Reading the guide and its diff…</T>
            </div>
          </DialogPanel>
        ) : null}
        {phase.status === "review" || phase.status === "publishing" ? (
          <>
            <div className="flex min-h-0 flex-1 flex-col border-t">
              <GuideSnapshotTour document={phase.document} />
            </div>
            <DialogFooter className="items-center">
              <p className="text-muted-foreground text-xs tabular-nums sm:mr-auto">
                {[
                  gt`About ${{ size: formatSnapshotBytes(phase.draft.sizeBytes) }}`,
                  gt`${plural(
                    { count: phase.document.guide.stops.length },
                    {
                      one: part`${{ count: phase.document.guide.stops.length }} stop`,
                      other: part`${{ count: phase.document.guide.stops.length }} stops`,
                    },
                  )}`,
                ].join(" · ")}
              </p>
              <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={!canShare || busy}
                onClick={() => void startPublish(phase.draft, phase.document)}
              >
                {busy ? <T>Publishing…</T> : <T>Publish link</T>}
              </Button>
            </DialogFooter>
          </>
        ) : null}
        {phase.status === "published" ? (
          <GuideReceipt environmentId={environmentId} snapshot={phase.snapshot} onClose={onClose} />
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
              <Button size="sm" onClick={() => void runPrepare()}>
                <T>Try again</T>
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function GuideReceipt({
  environmentId,
  snapshot,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: GuideSnapshotPublished;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const list = useGuideSnapshotList(environmentId, snapshot.pullRequest, true);
  const manage = () => {
    appAtomRegistry.set(sharedSnapshotsThreadFilterAtom, null);
    onClose();
    void navigate({ to: "/settings/archived", hash: SHARED_SNAPSHOTS_SECTION_ID });
  };
  return (
    <SnapshotLinkReceipt
      environmentId={environmentId}
      snapshot={snapshot}
      earlier={list.snapshots}
      earlierHeading={<T>Earlier links to this guide</T>}
      onManage={manage}
      onClose={onClose}
    />
  );
}
