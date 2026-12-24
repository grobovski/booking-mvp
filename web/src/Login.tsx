import { FormEvent, ReactNode, useEffect, useRef, useState } from 'react';
import { api, ApiError, Role, token, User } from './api';

interface Props {
  /** В какой кабинет вход: администратора или клиента. */
  role: Role;
  /** Дополнительные поля для нового пользователя (название бизнеса у администратора). */
  extra?: ReactNode;
  submitLabel: string;
  /** Подпись кнопки для нового пользователя, если она отличается. */
  newUserLabel?: string;
  onDone: (user: User) => void | Promise<void>;
}

/**
 * Вход по телефону в два шага: номер → код из СМС. В прототипе код всегда 0000.
 * Имя и фамилию спрашиваем только у нового пользователя: тот, кто уже записывался, вводит номер и код.
 */
export function Login({ role, extra, submitLabel, newUserLabel, onDone }: Props) {
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [registered, setRegistered] = useState(true);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sentCode = useRef('');
  const profileReady = registered || (firstName.trim() !== '' && lastName.trim() !== '');

  const run = async (fn: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'profile_required') setRegistered(false);
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api<{ phone: string; registered: boolean }>('POST', '/auth/request-code', { phone, role });
      setPhone(r.phone);
      setRegistered(r.registered);
      setCode('');
      sentCode.current = '';
      setStep('code');
    });
  };

  const verify = (e?: FormEvent) => {
    e?.preventDefault();
    void run(async () => {
      const r = await api<{ token: string; user: User }>('POST', '/auth/verify', { phone, role, code, firstName, lastName });
      token.set(role, r.token);
      await onDone(r.user);
    });
  };

  // У знакомого пользователя на экране одно поле, поэтому код из четырёх цифр отправляется сам.
  // Новый пользователь заполняет ещё имя — он отправляет форму кнопкой, чтобы она не ушла на полуслове.
  useEffect(() => {
    if (step === 'code' && registered && code.length === 4 && !busy && sentCode.current !== code) {
      sentCode.current = code;
      verify();
    }
  });

  if (step === 'phone')
    return (
      <form onSubmit={sendCode} className="form">
        <label>
          Телефон
          <input name="phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required autoFocus autoComplete="tel" placeholder="+7 999 123-45-67" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>Получить код</button>
      </form>
    );

  return (
    <form onSubmit={verify} className="form">
      <p>
        Код отправлен на <b>{phone}</b>. <button type="button" className="link" onClick={() => { setStep('phone'); setError(''); }}>Изменить номер</button>
      </p>
      {!registered && (
        <>
          <p className="muted">{role === 'admin' ? 'Этот номер ещё не зарегистрирован как администратор. Представьтесь:' : 'Вы записываетесь впервые. Представьтесь:'}</p>
          <div className="grid2">
            <label>
              Имя
              <input name="firstName" value={firstName} onChange={(e) => setFirstName(e.target.value)} required autoFocus autoComplete="given-name" />
            </label>
            <label>
              Фамилия
              <input name="lastName" value={lastName} onChange={(e) => setLastName(e.target.value)} required autoComplete="family-name" />
            </label>
          </div>
          {extra}
          <p className="muted small">Продолжая, вы соглашаетесь на обработку имени и номера телефона для записи и связи по ней.</p>
        </>
      )}
      <label className="narrow">
        Код из СМС
        <input name="code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} inputMode="numeric" maxLength={4} autoFocus={registered} autoComplete="one-time-code" placeholder="0000" />
      </label>
      <p className="muted small">Тестовый режим: СМС не отправляются, подойдёт любой код из 4 цифр, например 0000.</p>
      {error && <p className="error">{error}</p>}
      <button className="primary" disabled={busy || code.length < 4 || !profileReady}>{registered ? submitLabel : newUserLabel ?? submitLabel}</button>
    </form>
  );
}
