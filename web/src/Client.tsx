import { useCallback, useEffect, useRef, useState } from 'react';
import { api, Calendar, endTime, formatDate, MyBooking, User, WEEKDAYS, WEEKDAYS_SHORT } from './api';
import { Login } from './Login';

const cityOf = (timezone: string) => timezone.split('/').pop()!.replace(/_/g, ' ');

/** Страница записи по уникальной ссылке помещения. */
export function BookingPage({ slug, user, onLogin, go }: { slug: string; user: User | null; onLogin: (u: User) => void; go: (path: string) => void }) {
  const [calendar, setCalendar] = useState<Calendar | null>(null);
  const [error, setError] = useState('');
  const [date, setDate] = useState('');
  const [picked, setPicked] = useState<{ date: string; time: string } | null>(null);
  const [done, setDone] = useState<{ date: string; time: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  // На телефоне форма подтверждения и результат оказываются за краем экрана — прокручиваем к ним.
  useEffect(() => { if (picked) confirmRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [picked]);
  useEffect(() => { if (done || error) resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [done, error]);

  const load = useCallback(async () => {
    try {
      const c = await api<Calendar>('GET', `/public/resources/${slug}`);
      setCalendar(c);
      setDate((d) => d || c.days.find((x) => x.slots.some((s) => s.free > 0))?.date || c.days[0]?.date || '');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [slug]);
  useEffect(() => void load(), [load]);

  const book = async () => {
    if (!picked) return;
    setBusy(true);
    setError('');
    try {
      await api('POST', `/public/resources/${slug}/bookings`, picked);
      setDone(picked);
      setPicked(null);
    } catch (e) {
      setError((e as Error).message);
      setPicked(null);
    } finally {
      setBusy(false);
      void load();
    }
  };

  if (!calendar) return <div className="card">{error ? <p className="error">{error}</p> : 'Загрузка…'}</div>;
  const day = calendar.days.find((d) => d.date === date);
  const group = calendar.format === 'group';

  return (
    <>
      <div className="card">
        <h1>{calendar.name}</h1>
        <p className="muted">
          {calendar.organizationName !== calendar.name && <>{calendar.organizationName} · </>}
          {group ? (calendar.capacity ? `Групповая запись, до ${calendar.capacity} человек` : 'Групповая запись') : 'Индивидуальная запись'} · {calendar.slotMinutes} минут · время местное ({cityOf(calendar.timezone)})
        </p>
      </div>

      <div ref={resultRef} />
      {done && (
        <div className="card success" data-testid="booked">
          <b>Вы записаны: {formatDate(done.date)}, {done.time}–{endTime(done.time, calendar.slotMinutes)}</b>
          <div className="row">
            <button className="link" onClick={() => go('/my')}>Мои записи</button>
            <button className="link" onClick={() => setDone(null)}>Записаться ещё</button>
          </div>
        </div>
      )}
      {error && <div className="card"><p className="error">{error}</p></div>}

      <div className="card">
        <h2>Выберите день</h2>
        <div className="days">
          {calendar.days.map((d) => {
            const free = d.slots.filter((s) => s.free > 0).length;
            return (
              <button key={d.date} className={`day ${d.date === date ? 'active' : ''}`} disabled={!free} onClick={() => { setDate(d.date); setPicked(null); }}>
                <span className="muted">{WEEKDAYS_SHORT[d.weekday]}</span>
                <b>{formatDate(d.date)}</b>
                <span className="muted small">{free ? `${free} своб.` : d.closed ? 'закрыто' : d.slots.length ? 'нет мест' : 'нет записи'}</span>
              </button>
            );
          })}
        </div>

        {day && (
          <>
            <h2>{WEEKDAYS[day.weekday]}, {formatDate(day.date)}</h2>
            {day.slots.length === 0 && <p className="muted">На этот день записи нет.</p>}
            <div className="slots">
              {day.slots.map((s) => (
                <button
                  key={s.time}
                  className={`slot ${picked?.date === day.date && picked.time === s.time ? 'active' : ''}`}
                  disabled={s.free === 0}
                  onClick={() => { setPicked({ date: day.date, time: s.time }); setDone(null); setError(''); }}
                >
                  <b>{s.time}</b>
                  <span className="small">{s.free === 0 ? (group ? 'мест нет' : 'занято') : group && calendar.showSpots ? `свободно ${s.free} из ${s.capacity}` : 'свободно'}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {picked && (
        <div className="card" data-testid="confirm" ref={confirmRef}>
          <h2>Запись на {formatDate(picked.date)}, {picked.time}–{endTime(picked.time, calendar.slotMinutes)}</h2>
          {user ? (
            <div className="row">
              <span>{user.firstName} {user.lastName}, {user.phone}</span>
              <button className="primary" disabled={busy} onClick={() => void book()}>Записаться</button>
            </div>
          ) : (
            <Login role="client" submitLabel="Подтвердить и записаться" onDone={async (u) => { onLogin(u); await book(); }} />
          )}
        </div>
      )}
    </>
  );
}

/** Кабинет клиента: все его записи, в том числе к разным администраторам. */
export function MyBookings({ go, onSeen }: { go: (path: string) => void; onSeen: () => void }) {
  const [items, setItems] = useState<MyBooking[] | null>(null);
  const [error, setError] = useState('');
  // Отмены администратором, которых клиент ещё не видел: показываем один раз и отмечаем просмотренными.
  const [news, setNews] = useState<MyBooking[]>([]);
  const load = useCallback(() => api<MyBooking[]>('GET', '/me/bookings').then(setItems).catch((e) => setError(e.message)), []);
  useEffect(() => {
    void api<MyBooking[]>('GET', '/me/bookings')
      .then(async (list) => {
        setItems(list);
        const unseen = list.filter((b) => b.unseenCancellation);
        if (!unseen.length) return;
        setNews(unseen);
        await api('POST', '/me/bookings/seen');
        onSeen();
      })
      .catch((e) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancel = async (b: MyBooking) => {
    if (!confirm(`Отменить запись ${formatDate(b.date)} в ${b.time}?`)) return;
    setError('');
    try {
      await api('DELETE', `/me/bookings/${b.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
    void load();
  };

  if (!items) return <div className="card">{error || 'Загрузка…'}</div>;
  const upcoming = items.filter((b) => b.status === 'active' && !b.isPast).reverse();
  const rest = items.filter((b) => b.status !== 'active' || b.isPast);

  const row = (b: MyBooking) => (
    <tr key={b.id} className={b.status === 'cancelled' || b.isPast ? 'dim' : ''}>
      <td><b>{formatDate(b.date)}</b>, {b.time}–{endTime(b.time, b.durationMinutes)}</td>
      <td>
        <button className="link" onClick={() => go(`/c/${b.slug}`)}>{b.resourceName}</button>
        {b.organizationName !== b.resourceName && <span className="muted"> · {b.organizationName}</span>}
      </td>
      <td>{b.status === 'cancelled' ? (b.cancelledBy === 'admin' ? 'Отменена администратором' : 'Отменена вами') : b.isPast ? 'Прошла' : b.createdBy === 'admin' ? 'Активна · записал администратор' : 'Активна'}</td>
      <td className="right">
        {b.canCancel ? <button className="danger" onClick={() => void cancel(b)}>Отменить</button> : b.status === 'active' && !b.isPast ? <span className="muted small">срок отмены истёк</span> : null}
      </td>
    </tr>
  );

  return (
    <div className="card">
      <h1>Мои записи</h1>
      {news.length > 0 && (
        <div className="notice" data-testid="cancel-notice">
          <b>{news.length === 1 ? 'Администратор отменил вашу запись:' : 'Администратор отменил ваши записи:'}</b>
          {news.map((b) => (
            <div key={b.id}>{formatDate(b.date)}, {b.time} — {b.resourceName}. <button className="link" onClick={() => go(`/c/${b.slug}`)}>Выбрать другое время</button></div>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {items.length === 0 && <p className="muted">Записей пока нет. Откройте ссылку, которую вам прислал администратор, и выберите время.</p>}
      {upcoming.length > 0 && (
        <>
          <h2>Предстоящие</h2>
          <table data-testid="upcoming"><tbody>{upcoming.map(row)}</tbody></table>
        </>
      )}
      {rest.length > 0 && (
        <>
          <h2>Прошедшие и отменённые</h2>
          <table><tbody>{rest.map(row)}</tbody></table>
        </>
      )}
    </div>
  );
}
