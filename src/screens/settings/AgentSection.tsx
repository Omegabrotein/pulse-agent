// Settings › Send to my agent (`/settings?s=agent`), the fork's own card (upstream has no such screen). Three things:
// the receiver's address and its token (the token is a SecureStore secret), the switch that sends with each background
// sync (src/background/task.ts), and Send now, which runs the same upload (src/background/upload.ts) in the foreground
// and reports what came back. The address and the key are the person's: nothing here knows where their agent lives.
// Turning the switch on turns Background sync on too: without the WorkManager task nothing would ever run.
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { readSettings, writeSettings } from "@/background/settings";
import { syncRegistration } from "@/background/task";
import {
  endpointProblem,
  KEEP_DAYS,
  readEndpoint,
  readLastUpload,
  readToken,
  SUGGESTED_ENDPOINT,
  upload,
  writeEndpoint,
  writeToken,
  type AgentLastUpload,
} from "@/background/upload";
import { clock, DAY, formatDay } from "@/lib/format";
import { localDay } from "@/lib/time";
import { deviceTimeZone, queryCtx, useApp } from "@/state/app";
import { Button } from "@/ui/Button";
import { cn } from "@/ui/cn";
import { SectionShell } from "@/ui/shells/SectionShell";
import { Text } from "@/ui/Text";
import { toast } from "@/ui/Toast";
import { Field, HINT, ROW, ROW_LABEL, ROW_RULE, ROW_VALUE, SwitchRow, TextField } from "./controls";

const OK = "text-optimal-text";
const BAD = "text-recovery-red-text";

export function AgentSection() {
  const { t } = useTranslation("agent");
  const timeZone = useApp((a) => a.profile?.timeZone) ?? deviceTimeZone();
  const [on, setOn] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [savedEndpoint, setSavedEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [last, setLast] = useState<AgentLastUpload | null>(null);
  const [busy, setBusy] = useState(false);
  /** What the last Send now said: a count, or the receiver's refusal. */
  const [report, setReport] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(
    () =>
      Promise.all([readSettings(), readEndpoint(), readToken(), readLastUpload()]).then(([s, e, tk, l]) => {
        setOn(s.agentSync);
        setEndpoint(e);
        setSavedEndpoint(e);
        setHasToken(!!tk);
        setLast(l);
      }),
    [],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** A short code from upload.ts as the sentence Settings shows; an unknown one stands as it is. */
  const reason = (code: string): string => {
    switch (code) {
      case "network":
        return t("error.network");
      case "timeout":
        return t("error.timeout");
      case "not_configured":
        return t("error.not_configured");
      case "no_data":
        return t("error.no_data");
      case "export_failed":
        return t("error.export_failed");
      case "http_400":
        return t("error.http_400");
      case "http_401":
        return t("error.http_401");
      case "http_403":
        return t("error.http_403");
      case "http_404":
        return t("error.http_404");
      case "http_413":
        return t("error.http_413");
      case "http_500":
        return t("error.http_500");
      case "redirect":
        return t("error.redirect");
      default:
        return t("error.other", { code });
    }
  };

  const setEndpointField = (v: string) => {
    setEndpoint(v);
    setReport(null);
  };
  /** Saved when the field is left: a half-typed address is not worth a request. */
  const commitEndpoint = async () => {
    const saved = await writeEndpoint(endpoint);
    setEndpoint(saved);
    setSavedEndpoint(saved);
    if (saved || !endpoint.trim()) return;
    toast.error(t(endpointProblem(endpoint) === "insecure" ? "receiverInsecure" : "receiverError"));
  };
  const commitToken = async () => {
    const v = token.trim();
    if (!v) return;
    await writeToken(v);
    setToken("");
    setHasToken(true);
    toast.success(t("tokenSaved"));
  };

  const toggle = async (v: boolean) => {
    if (v && (!savedEndpoint || !hasToken)) {
      toast.error(t("needSetup"));
      return;
    }
    const next = await writeSettings({ agentSync: v });
    setOn(next.agentSync);
    // The upload rides on the background task; without it the switch would be a promise nothing keeps.
    if (v && !next.backgroundSync) {
      await writeSettings({ backgroundSync: true });
      await syncRegistration(true);
      toast.success(t("turnedOn"));
    }
  };

  const sendNow = async () => {
    if (!savedEndpoint || !hasToken) {
      toast.error(t("needSetup"));
      return;
    }
    setBusy(true);
    setReport(null);
    try {
      const r = await upload(queryCtx());
      setReport(r.ok ? { ok: true, text: t("sent", { days: r.days }) } : { ok: false, text: t("failed", { reason: reason(r.error) }) });
      setLast(await readLastUpload());
    } catch {
      setReport({ ok: false, text: t("failed", { reason: t("error.export_failed") }) });
    } finally {
      setBusy(false);
    }
  };

  const when = last ? `${formatDay(localDay(last.at / 1000, timeZone), DAY.monthDay)} ${clock(last.at, timeZone)}` : "";
  /** What is wrong with the address as it is typed, so the field says it before the person leaves it. */
  const problem = endpoint.trim() ? endpointProblem(endpoint) : null;

  return (
    <SectionShell variant="card" title={t("title")}>
      <Text className={cn(HINT, "mb-3")}>{t("cardHint", { days: KEEP_DAYS })}</Text>
      <SwitchRow
        rule={false}
        label={t("push")}
        hint={t("pushHint")}
        value={on}
        onChange={(v) => void toggle(v)}
      />
      <View className="mt-3 gap-2">
        <Field
          label={t("receiver")}
          hint={t("receiverHint")}
          error={problem === "insecure" ? t("receiverInsecure") : problem === "scheme" ? t("receiverError") : undefined}
        >
          <TextField
            value={endpoint}
            onChangeText={setEndpointField}
            onBlur={() => void commitEndpoint()}
            placeholder={SUGGESTED_ENDPOINT}
            invalid={!savedEndpoint && !!endpoint.trim()}
            keyboardType="url"
            autoCapitalize="none"
            autoComplete="off"
          />
        </Field>
        <Text className={HINT}>{t("httpNote")}</Text>
        <Field label={t("token")} hint={hasToken ? t("tokenOnFile") : t("tokenHint")}>
          <TextField
            value={token}
            onChangeText={setToken}
            onBlur={() => void commitToken()}
            placeholder={hasToken ? t("tokenOnFile") : t("tokenHint")}
            secureTextEntry
            autoCapitalize="none"
            autoComplete="off"
          />
        </Field>
      </View>
      <View className={cn(ROW, ROW_RULE, "mt-3")}>
        <Text className={ROW_LABEL}>{t("last")}</Text>
        <Text className={ROW_VALUE}>{last ? t("lastValue", { days: last.days, when }) : t("never")}</Text>
      </View>
      {report && <Text className={cn("mt-2 text-[13px] font-medium leading-[18px]", report.ok ? OK : BAD)}>{report.text}</Text>}
      <Button variant="secondary" className="mt-3" onPress={() => void sendNow()} disabled={busy}>
        {t("sendNow")}
      </Button>
    </SectionShell>
  );
}