import { useEffect, useState } from "react";
import type { Item } from "../../activity/index";
import type { Locale, en } from "../../../shared/i18n";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type RejectDialogProps = {
  item: Item | null;
  pluginName: string;
  locale: Locale;
  t: typeof en;
  submitting: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (item: Item, reason: string) => Promise<void>;
};

export function RejectDialog({
  item,
  pluginName,
  locale,
  t,
  submitting,
  error,
  onClose,
  onSubmit,
}: RejectDialogProps) {
  const [reason, setReason] = useState("");
  const [initialReason, setInitialReason] = useState("");
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    if (!item) return;
    const prefilled =
      locale === "ru"
        ? item.ownerSummary?.rejectReasonRu ||
          item.ownerSummary?.recommendationReasonRu ||
          t.rejectDefaultReason
        : item.ownerSummary?.rejectReplyEn ||
          item.ownerSummary?.recommendationReasonEn ||
          t.rejectDefaultReason;
    setReason(prefilled);
    setInitialReason(prefilled);
    setLocalError("");
  }, [item?.id, locale, t.rejectDefaultReason]);

  const trimmedReason = reason.trim();
  const edited = trimmedReason !== initialReason.trim();
  const needsTranslation =
    locale === "ru" && (edited || !item?.ownerSummary?.rejectReplyEn);
  const displayError = error || localError;

  function handleConfirm() {
    if (!item) return;
    if (!trimmedReason) {
      setLocalError(t.rejectReasonRequired);
      return;
    }
    setLocalError("");
    void onSubmit(item, reason);
  }

  return (
    <Dialog
      open={item !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {t.rejectDialogTitle} — {pluginName}
          </DialogTitle>
          <DialogDescription>{t.rejectDialogDescription}</DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label htmlFor="rp-reject-reason">{t.rejectReasonLabel}</Label>
          <Textarea
            id="rp-reject-reason"
            rows={4}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              if (localError) setLocalError("");
            }}
            disabled={submitting}
          />
          <p className="text-xs text-muted-foreground">
            {t.rejectEditTranslateHint}
          </p>
        </div>

        {displayError && (
          <p role="alert" className="rp-pill rp-pill-danger whitespace-pre-wrap">
            {displayError}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            {t.rejectCancel}
          </Button>
          <Button
            className="rp-accent"
            disabled={submitting || !trimmedReason}
            onClick={handleConfirm}
          >
            {submitting
              ? needsTranslation
                ? t.rejectTranslatingAndSending
                : t.rejectSending
              : t.rejectSendAndClose}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
