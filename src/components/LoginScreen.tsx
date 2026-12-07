import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { Mail, Lock, Eye, EyeOff, ChevronDown, LogIn, Check, UserRound } from 'lucide-react';
import './LoginScreen.css';

const REMEMBER_KEY = 'conciliacaopix.rememberedUser';

/** Marca da Água Cristal Sul: serra + assinatura com filete duplo. */
const AguaCristalLogo: React.FC = () => (
  <svg className="login-logo-agua" viewBox="0 0 460 168" role="img" aria-label="Água Cristal Sul">
    <defs>
      <linearGradient id="acs-mountain" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0%" stopColor="#123a78" />
        <stop offset="100%" stopColor="#08224e" />
      </linearGradient>
    </defs>

    {/* Serra */}
    <g>
      <path d="M30 96 L96 32 L134 60 L168 26 L214 66 L246 40 L292 84 L318 62 L366 96 Z" fill="url(#acs-mountain)" />
      <path d="M96 32 L134 60 L116 70 L104 58 L88 74 Z" fill="#ffffff" opacity="0.92" />
      <path d="M168 26 L214 66 L188 76 L176 62 L160 78 Z" fill="#ffffff" opacity="0.92" />
      <path d="M246 40 L292 84 L264 92 L252 76 L236 92 Z" fill="#ffffff" opacity="0.9" />
      <path d="M104 58 L120 74 L112 96 L92 96 Z" fill="#ffffff" opacity="0.28" />
      <path d="M176 62 L196 84 L184 96 L164 96 Z" fill="#ffffff" opacity="0.25" />
      <path d="M252 76 L272 96 L246 96 Z" fill="#ffffff" opacity="0.22" />
      <path d="M30 96 L366 96" stroke="#08224e" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M118 96 L128 88 L138 96" fill="#08224e" />
      <path d="M196 96 L208 86 L220 96" fill="#08224e" />
      <path d="M286 96 L296 89 L306 96" fill="#08224e" />
    </g>

    {/* Assinatura */}
    <text
      x="230"
      y="142"
      textAnchor="middle"
      fill="#0a2a5e"
      style={{ fontFamily: "Georgia, 'Times New Roman', serif", fontSize: 37, fontWeight: 700, letterSpacing: 1.4 }}
    >
      ÁGUA CRISTAL SUL
    </text>
    <rect x="86" y="151" width="288" height="2.6" fill="#0a2a5e" />
    <rect x="86" y="157.5" width="288" height="1.4" fill="#0a2a5e" opacity="0.85" />
  </svg>
);

/** Marca do ConciliaPix: quatro pétalas arredondadas em azul. */
const ConciliaPixMark: React.FC = () => (
  <svg className="login-mark" viewBox="0 0 64 64" aria-hidden="true">
    <defs>
      <linearGradient id="cp-blue" x1="0" y1="0" x2="0.6" y2="1">
        <stop offset="0%" stopColor="#4a9bf5" />
        <stop offset="100%" stopColor="#1a6fe0" />
      </linearGradient>
    </defs>
    <g fill="url(#cp-blue)">
      <rect x="8" y="8" width="25" height="25" rx="9" transform="rotate(45 20.5 20.5)" />
      <rect x="31" y="8" width="25" height="25" rx="9" transform="rotate(45 43.5 20.5)" />
      <rect x="8" y="31" width="25" height="25" rx="9" transform="rotate(45 20.5 43.5)" />
      <rect x="31" y="31" width="25" height="25" rx="9" transform="rotate(45 43.5 43.5)" />
    </g>
    <rect x="27.5" y="27.5" width="9" height="9" rx="2.6" transform="rotate(45 32 32)" fill="#ffffff" />
  </svg>
);

/** Selo do Cloudflare exibido no bloco de verificação de segurança. */
const CloudflareMark: React.FC = () => (
  <div className="login-cf">
    <svg viewBox="0 0 48 22" className="login-cf-cloud" aria-hidden="true">
      <path d="M33.5 17.6c.3-1.4.1-2.6-.6-3.5-.6-.8-1.7-1.3-2.9-1.4l-12.6-.2c-.1 0-.2 0-.2-.1s0-.2.1-.2l12.7-.2c1.5-.1 3.1-1.3 3.7-2.8l.7-1.9c0-.1 0-.2 0-.2C33.4 3.3 29.4 0 24.6 0c-4.4 0-8.2 2.8-9.5 6.8-.9-.6-2-.9-3.1-.7-2.1.3-3.7 2-4 4.1-.1.6 0 1.1.1 1.6C4 11.9 0 15.4 0 19.8c0 .4 0 .8.1 1.2 0 .1.1.2.2.2h32.9c.1 0 .2-.1.2-.2l.1-.3z" fill="#F6821F" />
      <path d="M38.6 7.6h-.4c-.1 0-.2.1-.2.2l-.5 1.8c-.3 1.4-.1 2.6.6 3.5.6.8 1.7 1.3 2.9 1.4l2.4.2c.1 0 .2 0 .2.1s0 .2-.1.2l-2.5.2c-1.5.1-3.1 1.3-3.7 2.8l-.2.6c0 .1 0 .2.1.2h10.3c.1 0 .2-.1.2-.2.2-.6.3-1.2.3-1.9 0-4.2-3.4-7.6-7.6-7.6z" fill="#FBAD41" />
    </svg>
    <div className="login-cf-text">
      <strong>CLOUDFLARE<sup>®</sup></strong>
      <span>
        <a href="https://www.cloudflare.com/privacypolicy/" target="_blank" rel="noreferrer">Privacidade</a>
        {' • '}
        <a href="https://www.cloudflare.com/website-terms/" target="_blank" rel="noreferrer">Termos</a>
      </span>
    </div>
  </div>
);

export const LoginScreen: React.FC = () => {
  const { users, login } = useAuth();
  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Usuário lembrado (opção "Lembrar-me") ou o primeiro da lista.
  useEffect(() => {
    if (users.length === 0) return;
    const remembered = localStorage.getItem(REMEMBER_KEY);
    const valid = remembered && users.some((u) => u.id === remembered);
    if (valid) {
      setSelectedUserId(remembered);
      setRemember(true);
    } else if (!selectedUserId) {
      setSelectedUserId(users[0].id);
    }
  }, [users, selectedUserId]);

  // Fecha a lista de usuários ao clicar fora.
  useEffect(() => {
    if (!userMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [userMenuOpen]);

  const selectedUser = users.find((u) => u.id === selectedUserId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId) {
      setErrorMsg('Selecione um usuário para entrar.');
      return;
    }
    if (!password) {
      setErrorMsg('Digite a senha de acesso deste usuário.');
      return;
    }

    try {
      setLoading(true);
      setErrorMsg(null);
      setNotice(null);
      if (remember) {
        localStorage.setItem(REMEMBER_KEY, selectedUserId);
      } else {
        localStorage.removeItem(REMEMBER_KEY);
      }
      await login(selectedUserId, password);
    } catch (err: any) {
      setErrorMsg(err.message || 'Senha incorreta. Não é permitido acessar sem a senha devida.');
    } finally {
      setLoading(false);
    }
  };

  const roleLabel = (role?: string) =>
    role === 'ADMIN' ? 'Administrador' : role === 'OPERATOR' ? 'Operador' : 'Auditor';

  return (
    <div className="login-page">
      <div className="login-bg-grid" aria-hidden="true" />
      <div className="login-bg-glow" aria-hidden="true" />

      <main className="login-card">
        <header className="login-brand">
          <AguaCristalLogo />

          <div className="login-app">
            <ConciliaPixMark />
            <span className="login-app-name">
              Concilia<span>Pix</span>
            </span>
          </div>

          <div className="login-tagline">
            <span className="login-tagline-line" />
            <p>Sistema de Conciliação Bancária e Recebimentos</p>
            <span className="login-tagline-line" />
          </div>
        </header>

        <form className="login-form" onSubmit={handleSubmit} noValidate>
          {/* Seleção de usuário no lugar do campo de e-mail */}
          <div className="login-field login-field-user" ref={menuRef}>
            <button
              type="button"
              className={`login-input login-user-trigger ${userMenuOpen ? 'is-open' : ''}`}
              onClick={() => {
                setUserMenuOpen((v) => !v);
                setErrorMsg(null);
              }}
              aria-haspopup="listbox"
              aria-expanded={userMenuOpen}
            >
              <Mail className="login-input-icon" aria-hidden="true" />
              <span className="login-user-value">
                {selectedUser ? (
                  <>
                    <strong>{selectedUser.name}</strong>
                    <small>{selectedUser.email}</small>
                  </>
                ) : (
                  <span className="login-user-placeholder">E-mail</span>
                )}
              </span>
              <ChevronDown className={`login-user-chevron ${userMenuOpen ? 'is-open' : ''}`} aria-hidden="true" />
            </button>

            {userMenuOpen && (
              <div className="login-user-menu" role="listbox">
                <p className="login-user-menu-title">Selecione o usuário</p>
                {users.length === 0 && <p className="login-user-empty">Carregando usuários...</p>}
                {users.map((u) => {
                  const active = u.id === selectedUserId;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`login-user-option ${active ? 'is-active' : ''}`}
                      onClick={() => {
                        setSelectedUserId(u.id);
                        setUserMenuOpen(false);
                        setErrorMsg(null);
                        setNotice(null);
                      }}
                    >
                      <span className="login-user-avatar">
                        {u.name.charAt(0).toUpperCase()}
                      </span>
                      <span className="login-user-option-info">
                        <strong>{u.name}</strong>
                        <small>{u.email}</small>
                      </span>
                      <span className="login-user-role">{roleLabel(u.role)}</span>
                      {active && <Check className="login-user-check" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Senha */}
          <div className="login-field">
            <Lock className="login-input-icon" aria-hidden="true" />
            <input
              type={showPassword ? 'text' : 'password'}
              className="login-input"
              placeholder="Senha"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setErrorMsg(null);
              }}
              autoComplete="current-password"
            />
            <button
              type="button"
              className="login-eye"
              onClick={() => setShowPassword((v) => !v)}
              title={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
              aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
            >
              {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </button>
          </div>

          <label className="login-remember">
            <span className={`login-checkbox ${remember ? 'is-checked' : ''}`}>
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => {
                  setRemember(e.target.checked);
                  if (!e.target.checked) localStorage.removeItem(REMEMBER_KEY);
                }}
              />
              {remember && <Check aria-hidden="true" />}
            </span>
            Lembrar-me
          </label>

          {errorMsg && <div className="login-error">{errorMsg}</div>}
          {notice && <div className="login-notice">{notice}</div>}

          <div className="login-security">
            <div className="login-security-status">
              <span className="login-security-check">
                <Check aria-hidden="true" />
              </span>
              <span>
                <strong>Verificação de segurança</strong>
                <small>Sucesso!</small>
              </span>
            </div>
            <span className="login-security-divider" />
            <CloudflareMark />
          </div>

          <button type="submit" className="login-submit" disabled={loading}>
            {loading ? (
              <>
                <span className="login-spinner" aria-hidden="true" />
                Validando senha...
              </>
            ) : (
              <>
                <LogIn aria-hidden="true" />
                Entrar no Sistema
              </>
            )}
          </button>

          <button
            type="button"
            className="login-link login-forgot"
            onClick={() =>
              setNotice(
                'A senha é individual por usuário. Peça a um administrador para redefini-la em Controle de Usuários.'
              )
            }
          >
            Esqueceu a senha?
          </button>

          <p className="login-signup">
            Não tem uma conta?{' '}
            <button
              type="button"
              className="login-link"
              onClick={() =>
                setNotice('O cadastro é criado por um administrador em Controle de Usuários.')
              }
            >
              Cadastre-se
            </button>
          </p>
        </form>

        <footer className="login-copyright">
          © {new Date().getFullYear()} Água Cristal Sul. Todos os direitos reservados.
        </footer>
      </main>

      <div className="login-waves" aria-hidden="true">
        <svg viewBox="0 0 1440 190" preserveAspectRatio="none">
          <path
            d="M0 120 C 220 40 380 30 600 74 C 820 118 980 150 1180 116 C 1310 94 1380 78 1440 66 L1440 190 L0 190 Z"
            fill="#1a73e8"
            opacity="0.95"
          />
          <path
            d="M0 152 C 240 96 420 86 660 116 C 900 146 1080 160 1260 138 C 1350 127 1400 118 1440 110 L1440 190 L0 190 Z"
            fill="#0a2a5e"
          />
        </svg>
      </div>
    </div>
  );
};
