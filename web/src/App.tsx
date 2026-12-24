import { useCallback, useEffect, useState } from 'react';
import { AdminPanel } from './Admin';
import { api, initials, Role, token, User } from './api';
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
  else page = <Home go={go} />;

  return (
    <div className={`shell ${area === 'admin' && admin?.hasOrganization ? 'wide' : ''}`}>
      <header>
        <button className="brand" onClick={() => go('/')}><span className="logo" aria-hidden="true" />Онлайн-запись</button>
        <nav>
          {area === 'admin' && <span className="rolebadge">Кабинет администратора</span>}
          {area === 'client' && client && path !== '/my' && <button className="navlink" onClick={() => go('/my')}>Мои записи{client.unseenCancellations > 0 && <span className="badge failed" data-testid="unseen"> отмена: {client.unseenCancellations}</span>}</button>}
          {me ? (
            <>
              <span className="who"><span className="avatar">{initials(me.user.firstName, me.user.lastName)}</span><span className="whoname">{me.user.firstName} {me.user.lastName}</span></span>
              <button className="navlink" onClick={() => void logout()}>Выйти</button>
            </>
          ) : (
            !slug && path !== '/' && <button className="navlink" onClick={() => go('/')}>На главную</button>
          )}
        </nav>
      </header>
      <main>{page}</main>
    </div>
  );
}

function Home({ go }: { go: (p: string) => void }) {
  return (
    <div className="home">
      <div className="hero">
        <h1>Расписание и запись клиентов по одной ссылке</h1>
        <p>Настройте рабочие дни и время, отправьте ссылку — клиенты сами выбирают свободное время и подтверждают запись по телефону.</p>
      </div>
      <div className="paths">
        <div className="panel">
          <h2>Администратору</h2>
          <p className="muted">Зарегистрируйтесь, настройте расписание и получите ссылку, по которой клиенты записываются сами.</p>
          <button className="primary" onClick={() => go('/admin')}>Создать расписание или войти</button>
        </div>
        <div className="panel">
          <h2>Клиенту</h2>
          <p className="muted">Чтобы записаться, откройте ссылку от администратора. В кабинете — ваши записи, их отмена и календари ваших площадок.</p>
          <button onClick={() => go('/my')}>Мои записи</button>
        </div>
      </div>
    </div>
  );
}

function ClientLogin({ onDone }: { onDone: () => Promise<void> }) {
  return (
    <div className="panel narrowcard">
      <h1>Мои записи</h1>
      <p className="muted">Войдите по номеру телефона, который указывали при записи.</p>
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
