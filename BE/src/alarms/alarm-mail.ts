import { frenchDecimal, frenchTime } from '../common/french';
import type { Language } from '../mail/language';
import type { Mail } from '../mail/mail.service';
import { LATEST } from '../functions/qualifier';
import { AlarmRule, AlarmState, BILLING_METRICS, EMAIL_METRICS, Evaluation, SYMBOL, WatchedKind } from './alarm-rules';

export interface AlarmChange {
  account: { id: string; name: string };
  alarm: Pick<AlarmRule, 'metric' | 'statistic' | 'period' | 'comparison' | 'threshold' | 'evaluationPeriods' | 'datapointsToAlarm'> & { name: string };
  /** The alarm's function's name, with the alias or the version its calls named (`checkout:live`), or null for the account's. */
  functionName: string | null;
  /** The version that ran the calls it watches, or $LATEST; null or absent for all of them. */
  executedVersion?: string | null;
  /** The database, bucket, queue, cache or topic it names; null or absent when it names none. */
  watched?: { kind: WatchedKind; name: string } | null;
  from: AlarmState;
  to: AlarmState;
  evaluation: Evaluation;
  at: Date;
  consoleUrl: string;
}

const FRENCH_STATES: Record<AlarmState, string> = { OK: 'OK', ALARM: 'ALARME', INSUFFICIENT_DATA: 'DONNÉES INSUFFISANTES' };
/** What an alarm names, in French, with its article. */
const FRENCH_KINDS: Record<WatchedKind, string> = { database: 'la base de données', bucket: 'le bucket', queue: "la file d'attente", cache: 'le cache', topic: 'le sujet' };
const frenchNumber = (value: number | null) => (value === null ? 'aucune' : frenchDecimal(String(value)));

/** The e-mail of an alarm's change, in the owner's language: what changed, when, why, and the alarm's rule. */
export function alarmMail(change: AlarmChange, language: Language): Omit<Mail, 'to'> {
  const { alarm, evaluation: e } = change;
  const billing = BILLING_METRICS.includes(alarm.metric);
  const what = billing ? alarm.metric : `${alarm.metric} ${alarm.statistic}`;
  const allMissing = e.missing === e.datapoints.length;
  if (language === 'fr') {
    const account = `du compte « ${change.account.name} » (${change.account.id})`;
    const ran = change.executedVersion ? ` (les appels qu'exécute ${change.executedVersion === LATEST ? LATEST : `sa version ${change.executedVersion}`})` : '';
    const on = change.functionName
      ? `la fonction « ${change.functionName} »${ran} ${account}`
      : change.watched
        ? `${FRENCH_KINDS[change.watched.kind]} « ${change.watched.name} » ${account}`
        : EMAIL_METRICS.includes(alarm.metric)
          ? `le courrier ${account}`
          : `le compte « ${change.account.name} » (${change.account.id})`;
    const reason = allMissing
      ? `Aucune donnée pour ${what} dans les ${e.datapoints.length} dernière(s) période(s) de ${alarm.period} s.`
      : billing
        ? `${alarm.metric} vaut ${frenchNumber(e.latest)}, ce qui ${e.breaching ? 'remplit' : 'ne remplit pas'} la condition ${SYMBOL[alarm.comparison]} ${frenchDecimal(String(alarm.threshold))}.`
        : `${e.breaching} des ${e.datapoints.length} dernière(s) période(s) de ${alarm.period} s remplissent ${what} ${SYMBOL[alarm.comparison]} ${frenchDecimal(String(alarm.threshold))} (${alarm.datapointsToAlarm} requise(s)${e.missing ? `, ${e.missing} sans donnée` : ''}) ; dernière valeur : ${frenchNumber(e.latest)}.`;
    return {
      subject: `${FRENCH_STATES[change.to]} : « ${alarm.name} » (${change.account.name})`,
      text: [
        `Votre alarme « ${alarm.name} » sur ${on} est passée de ${FRENCH_STATES[change.from]} à ${FRENCH_STATES[change.to]} le ${frenchTime(change.at)}.`,
        `Motif : ${reason}`,
        '',
        `Vos alarmes : ${change.consoleUrl}/alarms`,
      ].join('\n'),
    };
  }
  const ran = change.executedVersion ? ` (the calls ${change.executedVersion === LATEST ? LATEST : `its version ${change.executedVersion}`} runs)` : '';
  const account = `the account "${change.account.name}" (${change.account.id})`;
  const on = change.functionName
    ? `the function "${change.functionName}"${ran} of ${account}`
    : change.watched
      ? `the ${change.watched.kind} "${change.watched.name}" of ${account}`
      : EMAIL_METRICS.includes(alarm.metric)
        ? `the mail of ${account}`
        : account;
  const breach = `${what} ${SYMBOL[alarm.comparison]} ${alarm.threshold}`;
  const reason = allMissing
    ? `No datapoint for ${what} in the last ${e.datapoints.length} period(s) of ${alarm.period} s.`
    : billing
      ? `${alarm.metric} is ${e.latest}, which ${e.breaching ? 'meets' : "doesn't meet"} ${SYMBOL[alarm.comparison]} ${alarm.threshold}.`
      : `${e.breaching} of the last ${e.datapoints.length} period(s) of ${alarm.period} s meet ${breach} (${alarm.datapointsToAlarm} needed${e.missing ? `, ${e.missing} without data` : ''}); latest value: ${e.latest ?? 'none'}.`;
  return {
    subject: `${change.to}: "${alarm.name}" (${change.account.name})`,
    text: [
      `Your alarm "${alarm.name}" on ${on} went from ${change.from} to ${change.to} at ${change.at.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
      `Why: ${reason}`,
      '',
      `Your alarms: ${change.consoleUrl}/alarms`,
    ].join('\n'),
  };
}
