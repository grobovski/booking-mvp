import { useCallback, useEffect, useState } from 'react';
import { AdminPanel } from './Admin';
import { api, formatDate, initials, Role, token, User, Venue } from './api';
import { BookingPage, MyBookings } from './Client';
import { Login } from './Login';

interface Me { user: User; hasOrganization: boolean; unseenCancellations: number }

export function App() {
  const [path, setPath] = useState(location.pathname);
  // Два независимых входа: кабинет администратора и кабинет клиента.
  const [admin, setAdmin] = useState<Me | null>(null);
  const [client, setClient] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);

  const go = useCallback((to: string) => {
    history.pushState(null, '', to);
    setPath(to);
    window.scrollTo(0, 0);
  }, []);
  const refresh = useCallback(async (role: Role) => {
    const set = role === 'admin' ? setAdmin : setClient;
    if (!token.get(role)) return set(null);
    try {
      set(await api<Me>('GET', '/me', undefined, role));
    } catch {
      set(null);
    }
  }, []);

  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    window.addEventListener('popstate', onPop);
    void Promise.all([refresh('admin'), refresh('client')]).finally(() => setReady(true));
    return () => window.removeEventListener('popstate', onPop);
  }, [refresh]);

  const area: Role = path === '/admin' ? 'admin' : 'client';
  const me = area === 'admin' ? admin : client;
  const logout = async () => {
    await api('POST', '/auth/logout', undefined, area).catch(() => undefined);
    token.set(area, null);
    (area === 'admin' ? setAdmin : setClient)(null);
    if (!path.startsWith('/c/')) go('/');
  };

  const slug = path.match(/^\/c\/([a-z0-9]+)/)?.[1];
  let page;
  if (!ready) page = <div className="panel">Загрузка…</div>;
  else if (slug) page = <BookingPage slug={slug} user={client?.user ?? null} onLogin={() => void refresh('client')} go={go} />;
  else if (path === '/my') page = client ? <MyBookings user={client.user} go={go} onSeen={() => void refresh('client')} /> : <ClientLogin onDone={() => refresh('client')} />;
  else if (path === '/admin') page = admin?.hasOrganization ? <AdminPanel /> : <AdminRegister me={admin} onDone={() => refresh('admin')} />;
  else page = <Home go={go} signedIn={!!client} />;

  return (
    <div className={`shell ${area === 'admin' && admin?.hasOrganization ? 'wide' : ''}`}>
      <header>
        <button className="brand" onClick={() => go('/')}><span className="logo" aria-hidden="true" />Онлайн-запись</button>
        <nav>
          {area === 'admin' && <><button className="navlink" onClick={() => go('/')}>Площадки</button><span className="rolebadge">Кабинет администратора</span></>}
          {area === 'client' && path !== '/' && <button className="navlink" onClick={() => go('/')}>Площадки</button>}
          {area === 'client' && client && path !== '/my' && <button className="navlink" onClick={() => go('/my')}>Мои записи{client.unseenCancellations > 0 && <span className="badge failed" data-testid="unseen"> отмена: {client.unseenCancellations}</span>}</button>}
          {me ? (
            <>
              <span className="who"><span className="avatar">{initials(me.user.firstName, me.user.lastName)}</span><span className="whoname">{me.user.firstName} {me.user.lastName}</span></span>
              <button className="navlink" onClick={() => void logout()}>Выйти</button>
            </>
          ) : (
            area === 'client' && path !== '/my' && <button className="navlink" data-testid="client-login" onClick={() => go('/my')}>Войти</button>
          )}
        </nav>
      </header>
      <main>{page}</main>
    </div>
  );
}

/** Главная: каталог всех площадок, открытых для записи. */
function Home({ go, signedIn }: { go: (p: string) => void; signedIn: boolean }) {
  const [venues, setVenues] = useState<Venue[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  useEffect(() => void api<Venue[]>('GET', '/public/resources').then(setVenues).catch((e) => setError(e.message)), []);
  const q = query.trim().toLowerCase();
  const shown = (venues ?? []).filter((v) => !q || `${v.name} ${v.organizationName}`.toLowerCase().includes(q));
  return (
    <div className="home">
      <div className="hero">
        <h1>Выберите площадку и запишитесь на удобное время</h1>
        <p>Свободное время видно сразу. Запись подтверждается кодом из СМС, отменить её можно в кабинете.</p>
        {!signedIn && <p className="small">Уже записывались? <button className="link" onClick={() => go('/my')}>Войдите в кабинет</button>, чтобы увидеть свои записи.</p>}
      </div>
      {venues && venues.length > 6 && <input name="venueSearch" className="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск по названию" />}
      {error && <div className="banner fail"><p className="error">{error}</p></div>}
      {!venues && !error && <p className="muted">Загрузка площадок…</p>}
      {venues && venues.length === 0 && <div className="panel"><h2>Площадок пока нет</h2><p className="muted">Они появятся здесь, как только администратор настроит расписание и откроет запись.</p></div>}
      {venues && venues.length > 0 && shown.length === 0 && <p className="muted">По запросу ничего не найдено.</p>}
      <div className="catalog" data-testid="catalog">
        {shown.map((v) => (
          <button key={v.slug} className="venuecardlink" onClick={() => go(`/c/${v.slug}`)}>
            <span className="avatar big">{initials(v.name)}</span>
            <span className="grow">
              <b>{v.name}</b>
              <span className="muted small">{v.organizationName !== v.name && `${v.organizationName}, `}{v.format === 'group' ? (v.capacity ? `группа до ${v.capacity} человек` : 'групповая запись') : 'индивидуальная запись'}</span>
              <span className={`next ${v.next ? '' : 'none'}`}>{v.next ? `Ближайшее время: ${formatDate(v.next.date)}, ${v.next.time}` : 'Свободного времени пока нет'}</span>
            </span>
            <span className="cta">Выбрать время</span>
          </button>
        ))}
      </div>
      <p className="adminlink muted small">Сдаёте помещение или ведёте занятия? <button className="link" onClick={() => go('/admin')}>Вход для администраторов</button></p>
    </div>
  );
}

function ClientLogin({ onDone }: { onDone: () => Promise<void> }) {
  return (
    <div className="panel narrowcard">
      <h1>Мои записи</h1>
      <p className="muted">Войдите по номеру телефона. Если вы здесь впервые, попросим представиться.</p>
      <Login role="client" submitLabel="Войти" onDone={onDone} />
    </div>
  );
}

/** Регистрация администратора: имя, фамилия, телефон, название — и сразу готовое расписание по умолчанию. */
function AdminRegister({ me, onDone }: { me: Me | null; onDone: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const create = async () => {
    try {
      await api('POST', '/admin/organization', { name, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } catch (e) {
      // Администратор уже зарегистрирован — это вход, а не ошибка.
      if ((e as { code?: string }).code !== 'exists') return setError((e as Error).message);
    }
    await onDone();
  };
  const nameField = (
    <label>
      Название бизнеса <span className="muted">(необязательно)</span>
      <input name="businessName" value={name} onChange={(e) => setName(e.target.value)} placeholder="Студия танцев" />
    </label>
  );
  return (
    <div className="panel narrowcard">
      <h1>Кабинет администратора</h1>
      {me ? (
        <div className="form">
          <p className="muted">Вы вошли как {me.user.firstName} {me.user.lastName}. Осталось создать расписание.</p>
          {nameField}
          <button className="primary" onClick={() => void create()}>Создать расписание</button>
        </div>
      ) : (
        <>
          <p className="muted">Регистрация и вход — по номеру телефона. Введите номер: если он новый, попросим представиться.</p>
          <Login role="admin" extra={nameField} submitLabel="Войти" newUserLabel="Зарегистрироваться" onDone={create} />
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
