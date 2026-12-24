import { FormEvent, useCallback, useEffect, useState } from 'react';
import { AdminBooking, api, Day, Delivery, formatDate, formatStamp, InboxItem, Overview, Resource, Rule, WEEKDAYS, WEEKDAYS_SHORT, weekdayOf } from './api';

const TIMEZONES = ['Europe/Kaliningrad', 'Europe/Moscow', 'Europe/Samara', 'Asia/Yekaterinburg', 'Asia/Omsk', 'Asia/Novosibirsk', 'Asia/Krasnoyarsk', 'Asia/Irkutsk', 'Asia/Yakutsk', 'Asia/Vladivostok', 'Asia/Kamchatka', 'Asia/Almaty', 'Asia/Bangkok', 'UTC'];
type Tab = 'schedule' | 'bookings' | 'webhooks';
/** Время выбирается по часам: запись длится ровно час. Нестандартное сохранённое значение остаётся в списке. */
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);
const hours = (current: string) => [...new Set([...HOURS, current])].sort().map((t) => <option key={t}>{t}</option>);

export function AdminPanel() {
  const [data, setData] = useState<Overview | null>(null);
  const [resourceId, setResourceId] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('schedule');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const d = await api<Overview>('GET', '/admin');
      setData(d);
      setResourceId((id) => id ?? d.resources[0]?.id ?? null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const addResource = async (e: FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    try {
      const r = await api<Resource>('POST', '/admin/resources', { name });
      await load();
      setResourceId(r.id);
      setTab('schedule');
      setAdding(false);
      setNewName('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!data) return <div className="panel">{error || 'Загрузка…'}</div>;
  const resource = data.resources.find((r) => r.id === resourceId) ?? data.resources[0];
  const link = `${location.origin}/c/${resource.slug}`;

  return (
    <div className="admin">
      <aside className="side">
        <h1 className="org">{data.organization.name}</h1>
        <p className="sidelabel">Помещения</p>
        <div className="venuelist">
          {data.resources.map((r) => (
            <button key={r.id} className={`chip ${r.id === resource.id ? 'active' : ''}`} onClick={() => setResourceId(r.id)}>
              <span className={`dot ${r.isActive ? 'free' : 'draft'}`} title={r.isActive ? 'Запись открыта' : 'Черновик'} />
              <span className="grow">{r.name}</span>
            </button>
          ))}
        </div>
        {!adding && <button className="link addvenue" onClick={() => setAdding(true)}>+ Добавить помещение</button>}
        {adding && (
          <form className="addform" onSubmit={addResource}>
            <input name="resourceName" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Например, «Малый зал»" autoFocus />
            <div className="row">
              <button className="primary" disabled={!newName.trim()}>Добавить</button>
              <button type="button" className="link" onClick={() => setAdding(false)}>Отмена</button>
            </div>
          </form>
        )}
      </aside>

      <div className="content">
        <div className="panel venuecard">
          <div className="row wrap">
            <span className="avatar big">{resource.name.trim()[0]?.toUpperCase()}</span>
            <div className="grow">
              <h2 className="venuename">{resource.name}</h2>
              <p className="muted">{resource.format === 'group' ? `Групповая запись, до ${resource.capacity} человек` : 'Индивидуальная запись'}, {resource.slotMinutes} минут</p>
            </div>
            <span className={`badge ${resource.isActive ? 'delivered' : 'pending'}`}>{resource.isActive ? 'Запись открыта' : 'Черновик'}</span>
          </div>
          {resource.isActive ? (
            <div className="linkbox">
              <span className="muted small">Ссылка для записи клиентов</span>
              <div className="row wrap">
                <a href={link} target="_blank" rel="noreferrer" data-testid="public-link">{link}</a>
                <CopyButton text={link} />
              </div>
            </div>
          ) : (
            <div className="linkbox draft" data-testid="draft-note">
              <b>Осталось проверить расписание.</b>
              <span>Ниже заготовка: будни с 10:00 до 19:00. Поправьте её и нажмите «Сохранить и получить ссылку» — после этого клиенты смогут записываться.</span>
            </div>
          )}
          {error && <p className="error">{error}</p>}
        </div>

        <div className="tabs">
          {([['schedule', 'Расписание'], ['bookings', 'Записи'], ['webhooks', 'Webhook']] as [Tab, string][]).map(([id, label]) => (
            <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        {tab === 'schedule' && <ScheduleForm key={resource.id} data={data} resource={resource} onSaved={setData} />}
        {tab === 'bookings' && <BookingsTab key={resource.id} resource={resource} />}
        {tab === 'webhooks' && <WebhooksTab data={data} />}
      </div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button className="copy" onClick={() => void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
      {copied ? 'Скопировано' : 'Скопировать'}
    </button>
  );
}

function ScheduleForm({ data, resource, onSaved }: { data: Overview; resource: Resource; onSaved: (d: Overview) => void }) {
  const [name, setName] = useState(resource.name);
  const [organizationName, setOrganizationName] = useState(data.organization.name);
  const [format, setFormat] = useState(resource.format);
  const [capacity, setCapacity] = useState(Math.max(2, resource.capacity));
  const [timezone, setTimezone] = useState(resource.timezone);
  const [showSpots, setShowSpots] = useState(resource.showSpots);
  const [horizonDays, setHorizonDays] = useState(resource.horizonDays);
  const [minLead, setMinLead] = useState(resource.minLeadMinutes / 60);
  const [cancelDeadline, setCancelDeadline] = useState(resource.cancelDeadlineMinutes / 60);
  const [days, setDays] = useState<Record<number, { on: boolean; startTime: string; endTime: string; pause: boolean; breakStart: string; breakEnd: string }>>(() => {
    const map: Record<number, { on: boolean; startTime: string; endTime: string; pause: boolean; breakStart: string; breakEnd: string }> = {};
    for (let w = 1; w <= 7; w++) {
      const r = resource.rules.find((x) => x.weekday === w);
      map[w] = { on: !!r, startTime: r?.startTime ?? '10:00', endTime: r?.endTime ?? '19:00', pause: !!r?.breakStart, breakStart: r?.breakStart ?? '13:00', breakEnd: r?.breakEnd ?? '14:00' };
    }
    return map;
  });
  const [closedDates, setClosedDates] = useState(resource.closedDates);
  const [newClosed, setNewClosed] = useState('');
  const [state, setState] = useState<{ error?: string; saved?: boolean; busy?: boolean }>({});
  const setDay = (w: number, patch: Partial<{ on: boolean; startTime: string; endTime: string; pause: boolean; breakStart: string; breakEnd: string }>) => setDays((d) => ({ ...d, [w]: { ...d[w], ...patch } }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setState({ busy: true });
    const rules: Rule[] = Object.entries(days).filter(([, d]) => d.on).map(([w, d]) => ({ weekday: Number(w), startTime: d.startTime, endTime: d.endTime, breakStart: d.pause ? d.breakStart : null, breakEnd: d.pause ? d.breakEnd : null }));
    try {
      onSaved(await api<Overview>('PUT', `/admin/resources/${resource.id}`, { name, organizationName, format, capacity, showSpots, timezone, horizonDays, minLeadMinutes: Math.round(minLead * 60), cancelDeadlineMinutes: Math.round(cancelDeadline * 60), rules, closedDates }));
      setState({ saved: true });
      if (!resource.isActive) window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setState({ error: (err as Error).message });
    }
  };

  return (
    <form className="form stack" onSubmit={save}>
      <section className="panel form">
      <h2>Формат записи</h2>
      <label>
        Название
        <input name="name" value={name} onChange={(e) => setName(e.target.value)} required />
      </label>
      <div className="options">
        <label className={`option ${format === 'individual' ? 'on' : ''}`}><input type="radio" name="format" checked={format === 'individual'} onChange={() => setFormat('individual')} /><span><b>Индивидуальная</b><span className="muted small">один клиент на время</span></span></label>
        <label className={`option ${format === 'group' ? 'on' : ''}`}><input type="radio" name="format" checked={format === 'group'} onChange={() => setFormat('group')} /><span><b>Групповая</b><span className="muted small">несколько клиентов на время</span></span></label>
      </div>
      {format === 'group' && (
        <label className="narrow">
          Максимум участников
          <input name="capacity" type="number" min={2} max={500} value={capacity} onChange={(e) => setCapacity(Number(e.target.value))} />
        </label>
      )}
      <p className="muted small">Длительность одной записи — 60 минут.</p>
      </section>

      <section className="panel form">
      <h2>Рабочие дни и время</h2>
      <div className="week">
        {[1, 2, 3, 4, 5, 6, 7].map((w) => (
          <div key={w} className={`weekrow ${days[w].on ? '' : 'off'}`}>
            <label className="switch"><input type="checkbox" name={`day${w}`} checked={days[w].on} onChange={(e) => setDay(w, { on: e.target.checked })} /> {WEEKDAYS[w]}</label>
            {days[w].on ? (
              <span className="row wrap hoursrow">
                <select name={`start${w}`} value={days[w].startTime} onChange={(e) => setDay(w, { startTime: e.target.value })} aria-label={`${WEEKDAYS[w]}: начало`}>{hours(days[w].startTime)}</select>
                —
                <select name={`end${w}`} value={days[w].endTime} onChange={(e) => setDay(w, { endTime: e.target.value })} aria-label={`${WEEKDAYS[w]}: конец`}>{hours(days[w].endTime)}</select>
                {days[w].pause ? (
                  <>
                    <span className="muted">перерыв</span>
                    <select name={`breakStart${w}`} value={days[w].breakStart} onChange={(e) => setDay(w, { breakStart: e.target.value })} aria-label={`${WEEKDAYS[w]}: начало перерыва`}>{hours(days[w].breakStart)}</select>
                    —
                    <select name={`breakEnd${w}`} value={days[w].breakEnd} onChange={(e) => setDay(w, { breakEnd: e.target.value })} aria-label={`${WEEKDAYS[w]}: конец перерыва`}>{hours(days[w].breakEnd)}</select>
                    <button type="button" className="link" aria-label={`${WEEKDAYS[w]}: убрать перерыв`} onClick={() => setDay(w, { pause: false })}>×</button>
                  </>
                ) : (
                  <button type="button" className="link small" name={`addBreak${w}`} onClick={() => setDay(w, { pause: true })}>+ перерыв</button>
                )}
              </span>
            ) : (
              <span className="muted">выходной</span>
            )}
          </div>
        ))}
      </div>

      </section>

      <details className="panel more" open={closedDates.length > 0 || resource.minLeadMinutes > 0 || resource.cancelDeadlineMinutes > 0 || resource.horizonDays !== 14}>
      <summary>Дополнительно: закрытые даты, сроки записи и отмены, часовой пояс, название организации</summary>
      <h2>Закрытые даты</h2>
      <p className="muted">Праздники, отпуск, ремонт: в эти дни запись закрыта, даже если день недели рабочий.</p>
      <div className="row wrap">
        {closedDates.map((d) => (
          <span key={d} className="tag">{formatDate(d)}, {WEEKDAYS_SHORT[weekdayOf(d)]} <button type="button" className="link" aria-label={`Убрать ${d}`} onClick={() => setClosedDates(closedDates.filter((x) => x !== d))}>×</button></span>
        ))}
        <input type="date" name="closedDate" value={newClosed} onChange={(e) => setNewClosed(e.target.value)} />
        <button type="button" disabled={!newClosed} onClick={() => { setClosedDates([...new Set([...closedDates, newClosed])].sort()); setNewClosed(''); }}>Закрыть дату</button>
      </div>

      <h2>Правила записи</h2>
      <div className="grid2">
        <label>
          Название организации
          <input name="organizationName" value={organizationName} onChange={(e) => setOrganizationName(e.target.value)} required />
        </label>
        <label>
          Часовой пояс помещения
          <select name="timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {[...new Set([timezone, ...TIMEZONES])].map((z) => <option key={z}>{z}</option>)}
          </select>
        </label>
        <label>
          Запись открыта на, дней вперёд
          <input name="horizonDays" type="number" min={1} max={90} value={horizonDays} onChange={(e) => setHorizonDays(Number(e.target.value))} />
        </label>
        <label>
          Запись закрывается за, часов до начала
          <input name="minLead" type="number" min={0} max={168} step={0.5} value={minLead} onChange={(e) => setMinLead(Number(e.target.value))} />
        </label>
        <label>
          Клиент может отменить не позже чем за, часов
          <input name="cancelDeadline" type="number" min={0} max={168} step={0.5} value={cancelDeadline} onChange={(e) => setCancelDeadline(Number(e.target.value))} />
        </label>
      </div>
      {format === 'group' && (
        <label className="radio"><input type="checkbox" name="showSpots" checked={showSpots} onChange={(e) => setShowSpots(e.target.checked)} /> Показывать клиентам, сколько мест осталось</label>
      )}
      </details>

      {state.error && <p className="error">{state.error}</p>}
      <div className="savebar">
        <span className="muted small grow">Уже созданные записи при изменении расписания сохраняются.</span>
        <button className="primary" disabled={state.busy}>{resource.isActive ? 'Сохранить расписание' : 'Сохранить и получить ссылку'}</button>
        {state.saved && <span className="ok" data-testid="saved">Сохранено</span>}
      </div>
    </form>
  );
}

function BookingsTab({ resource }: { resource: Resource }) {
  const [data, setData] = useState<{ bookings: AdminBooking[]; days: Day[] } | null>(null);
  const [error, setError] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => api('GET', `/admin/resources/${resource.id}/bookings`).then(setData).catch((e) => setError(e.message)), [resource.id]);
  useEffect(() => void load(), [load]);

  const cancel = async (b: AdminBooking) => {
    if (!confirm(`Отменить запись: ${b.firstName} ${b.lastName}, ${formatDate(b.date)} в ${b.time}?`)) return;
    try {
      await api('DELETE', `/admin/bookings/${b.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
    void load();
  };

  if (!data) return <div className="panel">{error || 'Загрузка…'}</div>;
  const active = data.bookings.filter((b) => b.status === 'active' && !b.isPast);
  const q = query.trim().toLowerCase();
  const shown = (showAll ? data.bookings : active).filter((b) => !q || `${b.firstName} ${b.lastName} ${b.phone}`.toLowerCase().includes(q));
  const groups = new Map<string, AdminBooking[]>();
  for (const b of shown) groups.set(`${b.date} ${b.time}`, [...(groups.get(`${b.date} ${b.time}`) ?? []), b]);
  const today = active.filter((b) => b.date === data.days[0]?.date).length;
  const freeSlots = data.days.reduce((n, d) => n + d.slots.filter((s) => s.free > 0).length, 0);

  return (
    <div className="stack">
      <div className="stats">
        <div className="stat"><b>{active.length}</b><span>предстоящих записей</span></div>
        <div className="stat"><b>{today}</b><span>записей сегодня</span></div>
        <div className="stat"><b>{freeSlots}</b><span>свободных слотов</span></div>
      </div>
    <div className="panel">
      <div className="row wrap toolbar">
        <h2 className="grow">Записи</h2>
        <label className="radio small"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> показать прошедшие и отменённые</label>
        <button onClick={() => void load()}>Обновить</button>
        {!adding && <button className="primary" onClick={() => setAdding(true)}>+ Записать клиента</button>}
      </div>
      {data.bookings.length > 5 && <input name="search" className="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск по имени или телефону" />}
      {adding && <AdminBookingForm resource={resource} onClose={() => setAdding(false)} onDone={() => { setAdding(false); void load(); }} />}
      {error && <p className="error">{error}</p>}
      {shown.length === 0 && <p className="muted">{q ? 'Ничего не найдено.' : 'Записей пока нет. Отправьте клиентам ссылку для записи.'}</p>}
      {[...groups.entries()].map(([key, list]) => (
        <div key={key} className="group">
          <h3>
            <span className="timechip">{list[0].time}</span>
            {formatDate(list[0].date)}, {WEEKDAYS_SHORT[weekdayOf(list[0].date)]}
            <span className="muted"> — занято {list.filter((b) => b.status === 'active').length} из {resource.capacity}</span>
          </h3>
          <table>
            <tbody>
              {list.map((b) => (
                <tr key={b.id} className={b.status === 'cancelled' || b.isPast ? 'dim' : ''}>
                  <td><b>{b.firstName} {b.lastName}</b></td>
                  <td>{b.phone}</td>
                  <td>{b.status === 'cancelled' ? (b.cancelledBy === 'admin' ? 'Отменена вами' : 'Отменена клиентом') : b.isPast ? 'Прошла' : 'Активна'}{b.createdBy === 'admin' && <span className="muted small"> · записана вами</span>}</td>
                  <td className="right">{b.status === 'active' && !b.isPast && <button className="danger" onClick={() => void cancel(b)}>Отменить</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
    </div>
  );
}

/** Запись клиента администратором: по звонку или при личном визите. */
function AdminBookingForm({ resource, onDone, onClose }: { resource: Resource; onDone: () => void; onClose: () => void }) {
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [phone, setPhone] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Время предлагается по расписанию выбранного дня недели, без перерыва.
  const rule = date ? resource.rules.find((r) => r.weekday === weekdayOf(date)) : undefined;
  const times = rule ? HOURS.filter((t) => t >= rule.startTime && t < rule.endTime && !(rule.breakStart && rule.breakEnd && t >= rule.breakStart && t < rule.breakEnd)) : [];
  const closed = !!date && resource.closedDates.includes(date);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await api('POST', `/admin/resources/${resource.id}/bookings`, { date, time, phone, firstName, lastName });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form addbooking" onSubmit={submit} data-testid="admin-booking-form">
      <h3>Записать клиента</h3>
      {!resource.isActive && <p className="error">Сначала сохраните расписание.</p>}
      <div className="grid2">
        <label>
          Дата
          <input name="bookingDate" type="date" value={date} onChange={(e) => { setDate(e.target.value); setTime(''); }} required />
        </label>
        <label>
          Время
          <select name="bookingTime" value={time} onChange={(e) => setTime(e.target.value)} required disabled={!times.length || closed}>
            <option value="">{!date ? 'сначала выберите дату' : closed ? 'дата закрыта' : times.length ? 'выберите время' : 'в этот день недели выходной'}</option>
            {!closed && times.map((t) => <option key={t}>{t}</option>)}
          </select>
        </label>
        <label>
          Телефон клиента
          <input name="clientPhone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required placeholder="+7 999 123-45-67" />
        </label>
        <label>
          Имя
          <input name="clientFirstName" value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
        </label>
        <label>
          Фамилия
          <input name="clientLastName" value={lastName} onChange={(e) => setLastName(e.target.value)} required />
        </label>
      </div>
      <p className="muted small">Если клиент с таким номером уже записывался, запись добавится к нему и появится в его кабинете.</p>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={busy}>Записать</button>
        <button type="button" className="link" onClick={onClose}>Отмена</button>
      </div>
    </form>
  );
}

const STATUS: Record<Delivery['status'], string> = { delivered: 'Доставлено', pending: 'Ждёт повтора', failed: 'Не доставлено' };
const EVENTS: Record<string, string> = { 'booking.created': 'Новая запись', 'booking.cancelled': 'Отмена записи' };

function WebhooksTab({ data }: { data: Overview }) {
  const [url, setUrl] = useState(data.organization.webhookUrl);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [state, setState] = useState<{ error?: string; saved?: boolean }>({});
  const load = useCallback(async () => {
    try {
      setDeliveries(await api('GET', '/admin/webhooks'));
      setInbox(await api('GET', '/mock/inbox'));
    } catch (e) {
      setState({ error: (e as Error).message });
    }
  }, []);
  useEffect(() => void load(), [load]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('PUT', '/admin/webhook-url', { webhookUrl: url });
      setState({ saved: true });
    } catch (err) {
      setState({ error: (err as Error).message });
    }
  };
  const retry = async (id: number) => {
    try {
      setDeliveries(await api('POST', `/admin/webhooks/${id}/retry`));
      setInbox(await api('GET', '/mock/inbox'));
    } catch (e) {
      setState({ error: (e as Error).message });
    }
  };
  const pretty = (json: string) => JSON.stringify(JSON.parse(json), null, 2);

  return (
    <>
      <form className="panel form" onSubmit={save}>
        <h2>Куда отправлять уведомления</h2>
        <p className="muted">При каждой новой записи и отмене сервис отправляет POST-запрос с данными записи. {data.mockWebhook ? 'Если адрес не указан, запросы уходят во встроенную имитацию внешней системы — её журнал ниже.' : 'Пока адрес не указан, уведомления не отправляются.'}</p>
        <label>
          Адрес внешней системы
          <input name="webhookUrl" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/webhook" />
        </label>
        <p className="muted small">Секрет для проверки подписи (заголовок X-Webhook-Signature, HMAC-SHA256 от тела запроса): <code>{data.organization.webhookSecret}</code></p>
        {state.error && <p className="error">{state.error}</p>}
        <div className="row">
          <button className="primary">Сохранить адрес</button>
          {state.saved && <span className="ok">Сохранено</span>}
        </div>
      </form>

      <div className="panel">
        <div className="row"><h2 className="grow">Журнал отправок</h2><button onClick={() => void load()}>Обновить</button></div>
        {deliveries.length === 0 && <p className="muted">Отправок пока нет: они появятся после первой записи.</p>}
        {deliveries.length > 0 && (
          <table data-testid="deliveries">
            <thead><tr><th>№</th><th>Событие</th><th>Создано</th><th>Адрес</th><th>Статус</th><th>Попыток</th><th></th></tr></thead>
            <tbody>
              {deliveries.map((d) => (
                <FragmentRow key={d.id} open={open === `d${d.id}`} detail={pretty(d.payload)}>
                  <td data-label="№">{d.id}</td>
                  <td>{EVENTS[d.event] ?? d.event}</td>
                  <td>{formatStamp(d.createdAt)}</td>
                  <td className="break">{d.url}</td>
                  <td><span className={`badge ${d.status}`}>{STATUS[d.status]}</span>{d.lastError && <div className="muted small">{d.lastError}</div>}</td>
                  <td data-label="Попыток:">{d.attempts}</td>
                  <td className="right">
                    <button className="link" onClick={() => setOpen(open === `d${d.id}` ? null : `d${d.id}`)}>данные</button>
                    {d.status !== 'delivered' && <button className="link" onClick={() => void retry(d.id)}>повторить</button>}
                  </td>
                </FragmentRow>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data.mockWebhook && (
      <div className="panel">
        <h2>Что получила внешняя система (имитация)</h2>
        {inbox.length === 0 && <p className="muted">Пока ничего не получено.</p>}
        {inbox.length > 0 && (
          <table data-testid="inbox">
            <thead><tr><th>Получено</th><th>Событие</th><th>№ отправки</th><th>Подпись</th><th></th></tr></thead>
            <tbody>
              {inbox.map((i) => (
                <FragmentRow key={i.id} open={open === `i${i.id}`} detail={pretty(i.payload)}>
                  <td>{formatStamp(i.receivedAt)}</td>
                  <td>{EVENTS[i.event ?? ''] ?? i.event}</td>
                  <td data-label="№ отправки:">{i.deliveryId}</td>
                  <td><span className={`badge ${i.signatureOk ? 'delivered' : 'failed'}`}>{i.signatureOk ? 'Верна' : 'Не совпала'}</span></td>
                  <td className="right"><button className="link" onClick={() => setOpen(open === `i${i.id}` ? null : `i${i.id}`)}>данные</button></td>
                </FragmentRow>
              ))}
            </tbody>
          </table>
        )}
      </div>
      )}
    </>
  );
}

function FragmentRow({ children, open, detail }: { children: React.ReactNode; open: boolean; detail: string }) {
  return (
    <>
      <tr>{children}</tr>
      {open && <tr><td colSpan={7}><pre>{detail}</pre></td></tr>}
    </>
  );
}
