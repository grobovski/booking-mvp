import { useCallback, useEffect, useRef, useState } from 'react';
import { addDays, api, Calendar, dayNumber, endTime, formatDate, initials, monthName, monthShort, MyBooking, User, Venue, WEEKDAYS, WEEKDAYS_SHORT, weekdayOf } from './api';
import { Login } from './Login';

const cityOf = (timezone: string) => timezone.split('/').pop()!.replace(/_/g, ' ');
const formatLine = (c: Calendar) =>
  c.format === 'group' ? (c.capacity ? `Групповая запись, до ${c.capacity} человек` : 'Групповая запись') : 'Индивидуальная запись';

/**
 * Календарь площадки с записью: сетка дней, время выбранного дня, подтверждение.
 * Один и тот же блок работает на странице по ссылке и в кабинете клиента.
 */
export function VenueCalendar({ slug, user, onLogin, onBooked, go, header, bookings }: { slug: string; bookings?: MyBooking[]; user: User | null; onLogin?: (u: User) => void; onBooked?: () => void; go: (path: string) => void; header?: boolean }) {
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
  useEffect(() => { if (done || error) resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [done, error]);

  // Записи клиента: кабинет передаёт их сам, страница по ссылке загружает после входа.
  const [loaded, setLoaded] = useState<MyBooking[]>([]);
  const loadMine = useCallback(async () => {
    if (!user || bookings) return;
    setLoaded(await api<MyBooking[]>('GET', '/me/bookings').catch(() => []));
  }, [user, bookings]);
  useEffect(() => void loadMine(), [loadMine]);
  const own = (bookings ?? (user ? loaded : [])).filter((b) => b.slug === slug && b.status === 'active' && !b.isPast).sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
  const mine = new Set(own.map((b) => `${b.date} ${b.time}`));
  const ownDays = new Set(own.map((b) => b.date));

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
      onBooked?.();
    } catch (e) {
      setError((e as Error).message);
      setPicked(null);
    } finally {
      setBusy(false);
      void load();
      void loadMine();
    }
  };
  const cancel = async (b: MyBooking) => {
    if (!confirm(`Отменить запись ${formatDate(b.date)} в ${b.time}?`)) return;
    setError('');
    setDone(null);
    try {
      await api('DELETE', `/me/bookings/${b.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
    onBooked?.();
    void load();
    void loadMine();
  };

  if (!calendar) return <div className="panel">{error ? <p className="error">{error}</p> : <p className="muted">Загрузка расписания…</p>}</div>;
  const day = calendar.days.find((d) => d.date === date);
  const group = calendar.format === 'group';
  const first = calendar.days[0]?.date;
  const last = calendar.days[calendar.days.length - 1]?.date;
  // Сетка недель: от понедельника первой недели до воскресенья последней.
  const cells: string[] = [];
  if (first && last) for (let d = addDays(first, 1 - weekdayOf(first)); d <= addDays(last, 7 - weekdayOf(last)); d = addDays(d, 1)) cells.push(d);
  const byDate = new Map(calendar.days.map((d) => [d.date, d]));
  const title = first && last ? (monthName(first) === monthName(last) ? monthName(first) : `${monthName(first)} — ${monthName(last).toLowerCase()}`) : '';

  return (
    <div className="venue">
      {header && (
        <div className="venuehead">
          <span className="avatar big">{initials(calendar.name)}</span>
          <div>
            <h1>{calendar.name}</h1>
            <p className="muted">{calendar.organizationName !== calendar.name && <>{calendar.organizationName}, </>}{formatLine(calendar).toLowerCase()}</p>
          </div>
        </div>
      )}
      <div className="facts">
        {!header && <span>{formatLine(calendar)}</span>}
        <span>Длительность {calendar.slotMinutes} минут</span>
        <span>Время местное: {cityOf(calendar.timezone)}</span>
      </div>

      <div ref={resultRef} />
      {done && (
        <div className="banner success" data-testid="booked">
          <b>Вы записаны: {formatDate(done.date)}, {done.time}–{endTime(done.time, calendar.slotMinutes)}</b>
          <div className="row">
            {header && <button className="link" onClick={() => go('/my')}>Мои записи</button>}
            <button className="link" onClick={() => setDone(null)}>{header ? 'Записаться ещё' : 'Понятно'}</button>
          </div>
        </div>
      )}
      {error && <div className="banner fail"><p className="error">{error}</p></div>}

      {own.length > 0 && (
        <div className="ownlist" data-testid="own-bookings">
          <h3>{own.length === 1 ? 'Ваша запись здесь' : 'Ваши записи здесь'}</h3>
          {own.map((b) => (
            <div key={b.id} className="ownrow">
              <span className="datetile"><b>{dayNumber(b.date)}</b><span>{monthShort(b.date)}</span></span>
              <span className="grow"><b>{WEEKDAYS[weekdayOf(b.date)]}, {b.time}–{endTime(b.time, b.durationMinutes)}</b>{b.createdBy === 'admin' && <span className="muted small"> записал администратор</span>}</span>
              {b.canCancel ? <button className="danger" onClick={() => void cancel(b)}>Отменить</button> : <span className="muted small">срок отмены истёк</span>}
            </div>
          ))}
        </div>
      )}

      <div className="booking">
        <div className="panel">
          <div className="calhead"><h2>{title}</h2><span className="legend"><i className="dot free" /> есть время <i className="dot none" /> нет{ownDays.size > 0 && <><i className="dot own" /> вы записаны</>}</span></div>
          <div className="month">
            {WEEKDAYS_SHORT.slice(1).map((w) => <span key={w} className="wd">{w}</span>)}
            {cells.map((c) => {
              const d = byDate.get(c);
              if (!d) return <span key={c} className="cell out">{dayNumber(c)}</span>;
              const free = d.slots.filter((s) => s.free > 0).length;
              return (
                <button key={c} className={`day ${c === date ? 'active' : ''} ${ownDays.has(c) ? 'own' : ''}`} disabled={!free && !ownDays.has(c)} onClick={() => { setDate(c); setPicked(null); }} title={ownDays.has(c) ? 'Вы записаны на этот день' : free ? `${free} своб.` : d.closed ? 'закрыто' : d.slots.length ? 'нет мест' : 'нет записи'}>
                  {ownDays.has(c) && <i className="ownmark" aria-label="вы записаны" />}
                  <b>{dayNumber(c)}</b>
                  <span className="small">{free ? `${free} своб.` : d.closed ? 'закрыто' : ownDays.has(c) ? 'мест нет' : '—'}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="panel">
          {day && (
            <>
              <h2>{WEEKDAYS[day.weekday]}, {formatDate(day.date)}</h2>
              {day.slots.length === 0 && <p className="muted">На этот день записи нет. Выберите другой день в календаре.</p>}
              <div className="slots">
                {day.slots.map((s) => {
                  // Время, на которое клиент уже записан на этой площадке.
                  const taken = mine.has(`${day.date} ${s.time}`);
                  return (
                  <button
                    key={s.time}
                    className={`slot ${taken ? 'mine' : ''} ${picked?.date === day.date && picked.time === s.time ? 'active' : ''}`}
                    disabled={s.free === 0 || taken}
                    onClick={() => { setPicked({ date: day.date, time: s.time }); setDone(null); setError(''); }}
                  >
                    <b>{s.time}</b>
                    <span className="small">{taken ? 'вы записаны' : s.free === 0 ? (group ? 'мест нет' : 'занято') : group && calendar.showSpots ? `свободно ${s.free} из ${s.capacity}` : 'свободно'}</span>
                  </button>
                  );
                })}
              </div>
            </>
          )}

          {picked && (
            <div className="confirm" data-testid="confirm" ref={confirmRef}>
              <h3>{calendar.name}: {formatDate(picked.date)}, {picked.time}–{endTime(picked.time, calendar.slotMinutes)}</h3>
              {user ? (
                <div className="row wrap">
                  <span className="grow">{user.firstName} {user.lastName}, {user.phone}</span>
                  <button className="primary" disabled={busy} onClick={() => void book()}>Записаться</button>
                </div>
              ) : (
                <Login role="client" submitLabel="Подтвердить и записаться" onDone={async (u) => { onLogin?.(u); await book(); }} />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Страница записи по уникальной ссылке помещения. */
export function BookingPage({ slug, user, onLogin, go }: { slug: string; user: User | null; onLogin: (u: User) => void; go: (path: string) => void }) {
  return <VenueCalendar slug={slug} user={user} onLogin={onLogin} go={go} header />;
}

const statusOf = (b: MyBooking) =>
  b.status === 'cancelled' ? (b.cancelledBy === 'admin' ? 'Отменена администратором' : 'Отменена вами') : b.isPast ? 'Прошла' : b.createdBy === 'admin' ? 'Активна · записал администратор' : 'Активна';

/** Кабинет клиента: его записи к разным администраторам и календари площадок, куда он может записаться. */
export function MyBookings({ user, go, onSeen }: { user: User; go: (path: string) => void; onSeen: () => void }) {
  const [items, setItems] = useState<MyBooking[] | null>(null);
  const [venues, setVenues] = useState<Venue[]>([]);
  const [venue, setVenue] = useState('');
  const [error, setError] = useState('');
  // Отмены администратором, которых клиент ещё не видел: показываем один раз и отмечаем просмотренными.
  const [news, setNews] = useState<MyBooking[]>([]);
  const load = useCallback(() => api<MyBooking[]>('GET', '/me/bookings').then(setItems).catch((e) => setError(e.message)), []);
  useEffect(() => {
    void api<Venue[]>('GET', '/me/venues').then((v) => { setVenues(v); setVenue((s) => s || v[0]?.slug || ''); }).catch(() => undefined);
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
  const openVenue = (slug: string) => {
    if (!venues.some((v) => v.slug === slug)) return go(`/c/${slug}`);
    setVenue(slug);
    document.getElementById('venues')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (!items) return <div className="panel">{error || 'Загрузка…'}</div>;
  const upcoming = items.filter((b) => b.status === 'active' && !b.isPast).reverse();
  const rest = items.filter((b) => b.status !== 'active' || b.isPast);

  const ticket = (b: MyBooking) => (
    <div key={b.id} className={`ticket ${b.status === 'cancelled' || b.isPast ? 'dim' : ''}`}>
      <div className="datetile"><b>{dayNumber(b.date)}</b><span>{monthShort(b.date)}</span><span className="muted">{WEEKDAYS_SHORT[weekdayOf(b.date)]}</span></div>
      <div className="grow">
        <div className="when">{b.time}–{endTime(b.time, b.durationMinutes)}</div>
        <button className="link" onClick={() => openVenue(b.slug)}>{b.resourceName}</button>
        {b.organizationName !== b.resourceName && <span className="muted">, {b.organizationName}</span>}
        <div className="muted small">{statusOf(b)}</div>
      </div>
      <div className="right">
        {b.canCancel ? <button className="danger" onClick={() => void cancel(b)}>Отменить</button> : b.status === 'active' && !b.isPast ? <span className="muted small">срок отмены истёк</span> : null}
      </div>
    </div>
  );

  return (
    <>
      <div className="pagehead">
        <h1>Мои записи</h1>
        <p className="muted">{user.firstName}, здесь ваши записи и календари всех площадок, куда можно записаться.</p>
      </div>
      {news.length > 0 && (
        <div className="banner warn" data-testid="cancel-notice">
          <b>{news.length === 1 ? 'Администратор отменил вашу запись:' : 'Администратор отменил ваши записи:'}</b>
          {news.map((b) => (
            <div key={b.id}>{formatDate(b.date)}, {b.time} — {b.resourceName}. <button className="link" onClick={() => openVenue(b.slug)}>Выбрать другое время</button></div>
          ))}
        </div>
      )}
      {error && <div className="banner fail"><p className="error">{error}</p></div>}

      <section className="panel">
        <h2>Предстоящие</h2>
        {upcoming.length === 0 && <p className="muted">{items.length === 0 ? 'Записей пока нет. Выберите площадку и время в календаре ниже.' : 'Предстоящих записей нет. Выберите время в календаре ниже.'}</p>}
        {upcoming.length > 0 && <div className="tickets" data-testid="upcoming">{upcoming.map(ticket)}</div>}
      </section>

      <section className="panel" id="venues" data-testid="venues">
        <h2>Записаться</h2>
        {venues.length === 0 && <p className="muted">Площадок, открытых для записи, пока нет.</p>}
        {venues.length > 1 && (
          <div className="venuetabs">
            {venues.map((v) => (
              <button key={v.slug} className={`venuetab ${v.slug === venue ? 'active' : ''}`} onClick={() => setVenue(v.slug)}>
                <span className="avatar">{initials(v.name)}</span>
                <span><b>{v.name}</b>{v.organizationName !== v.name && <span className="muted small">{v.organizationName}</span>}</span>
              </button>
            ))}
          </div>
        )}
        {venues.length === 1 && <p className="venueone"><span className="avatar">{initials(venues[0].name)}</span><b>{venues[0].name}</b>{venues[0].organizationName !== venues[0].name && <span className="muted">{venues[0].organizationName}</span>}</p>}
        {venue && <VenueCalendar key={venue} slug={venue} user={user} bookings={items} go={go} onBooked={() => void load()} />}
      </section>

      {rest.length > 0 && (
        <section className="panel">
          <h2>Прошедшие и отменённые</h2>
          <div className="tickets">{rest.map(ticket)}</div>
        </section>
      )}
    </>
  );
}
