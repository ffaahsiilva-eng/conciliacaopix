import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useCompany } from '../context/CompanyContext';
import { useReconciliationSession } from '../context/ReconciliationSessionContext';
import {
  ChevronDown,
  UserCheck,
  Menu,
  Key,
  Users,
  LogOut,
  Building2,
  Check,
  Database,
  Bell,
  HelpCircle,
  Activity,
  Search,
  ShieldCheck,
  Filter
} from 'lucide-react';
import { ChangePasswordModal } from './ChangePasswordModal';
import { SwitchUserModal } from './SwitchUserModal';
import { BackupModal } from './BackupModal';

type TabId = 'conciliation' | 'drivers' | 'sessions' | 'batches' | 'reports' | 'users' | 'backup' | 'logs';

interface TopHeaderProps {
  currentTab: TabId;
  onOpenUpload: () => void;
  onOpenStartSession: () => void;
  toggleSidebar: () => void;
}

export const TopHeader: React.FC<TopHeaderProps> = ({
  currentTab,
  toggleSidebar
}) => {
  const { currentUser, logout } = useAuth();
  const { currentCompany, setCurrentCompany, availableCompanies, canSwitchCompany } = useCompany();
  const { isSessionActive, activeDriver } = useReconciliationSession();
  const [userDropdownOpen, setUserDropdownOpen] = useState(false);
  const [companyDropdownOpen, setCompanyDropdownOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [changePasswordModalOpen, setChangePasswordModalOpen] = useState(false);
  const [switchUserModalOpen, setSwitchUserModalOpen] = useState(false);
  const [backupModalOpen, setBackupModalOpen] = useState(false);

  const isMatriz = currentCompany.id === 'matriz' || currentCompany.code === 'MATRIZ';

  const getTabTitle = () => {
    switch (currentTab) {
      case 'conciliation':
        return {
          title: 'Conciliação Bancária de Extratos',
          subtitle: `Conferência de recebimentos Pix na ${currentCompany.name}`
        };
      case 'drivers':
        return {
          title: 'Cadastro de Motoristas da Empresa',
          subtitle: `Frota e motoristas vinculados à ${currentCompany.name}`
        };
      case 'sessions':
        return {
          title: 'Histórico de Acertos Concluídos',
          subtitle: `Consultas e comprovantes da ${currentCompany.name}`
        };
      case 'batches':
        return {
          title: 'Extratos Bancários Importados',
          subtitle: `Arquivos OFX e CSV importados na ${currentCompany.name}`
        };
      case 'reports':
        return {
          title: 'Relatórios Gerenciais',
          subtitle: `Totalizadores de acertos e bancos da ${currentCompany.name}`
        };
      case 'logs':
        return {
          title: 'Trilha de Auditoria & Logs',
          subtitle: `Atividades sensíveis de usuários na ${currentCompany.name}`
        };
      case 'backup':
        return {
          title: 'Configurações, Backup & Restauração',
          subtitle: 'Segurança diária, exportação de arquivos e recuperação na nuvem'
        };
      case 'users':
        return {
          title: 'Controle de Usuários e Permissões',
          subtitle: 'Acessos por empresa (Matriz / Filial), operadores e auditores'
        };
    }
  };

  const { title, subtitle } = getTabTitle();

  return (
    <>
      <header className="fluent-topbar">
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, minWidth: 0 }}>
          <button
            onClick={toggleSidebar}
            className="header-icon-btn"
            title="Mostrar / ocultar menu lateral"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div className="fluent-page-title">
            <h1>{title}</h1>
            <p>{subtitle}</p>
          </div>
        </div>

        <div className="fluent-header-actions">
          {/* Unidade ativa */}
          <div className="relative">
            <button
              type="button"
              onClick={() => canSwitchCompany && setCompanyDropdownOpen(!companyDropdownOpen)}
              className="dash-action is-company"
              style={{ height: 44, padding: '0 14px', fontSize: 13, gap: 8 }}
              title={canSwitchCompany ? 'Trocar unidade' : currentCompany.name}
            >
              <Building2 style={{ width: 17, height: 17, color: '#1a56e8' }} />
              <span style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {currentCompany.name}
              </span>
              {canSwitchCompany && <ChevronDown style={{ width: 15, height: 15, color: '#1a56e8' }} />}
            </button>

            {companyDropdownOpen && canSwitchCompany && (
              <div className="header-popover" style={{ width: 260 }}>
                <div className="fixed inset-0 z-[-1] cursor-default" onClick={() => setCompanyDropdownOpen(false)} />
                <p style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.8, textTransform: 'uppercase', color: '#8a99ad', margin: '0 0 8px 4px' }}>
                  Unidades disponíveis
                </p>
                {availableCompanies.map((c) => {
                  const active = c.id === currentCompany.id;
                  return (
                    <button
                      key={c.id}
                      onClick={() => {
                        setCurrentCompany(c.id);
                        setCompanyDropdownOpen(false);
                      }}
                      className="w-full text-left px-3 py-2 rounded-xl text-xs flex items-center gap-2.5 transition-colors cursor-pointer"
                      style={{ background: active ? '#eaf1ff' : 'transparent', color: active ? '#1a56e8' : '#334155', fontWeight: active ? 700 : 600 }}
                    >
                      <Building2 style={{ width: 15, height: 15, flexShrink: 0 }} />
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                      {active && <Check style={{ width: 14, height: 14 }} />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Status */}
          <span className="fluent-status-badge" title="Sincronização com o servidor ativa">
            Conectado
          </span>

          {/* Notificações */}
          <div className="relative">
            <button
              type="button"
              className="header-icon-btn"
              onClick={() => { setBellOpen(!bellOpen); setHelpOpen(false); setUserDropdownOpen(false); }}
              title="Notificações"
            >
              <Bell style={{ width: 18, height: 18 }} />
              {isSessionActive && <span className="header-dot" />}
            </button>

            {bellOpen && (
              <div className="header-popover" style={{ width: 340 }}>
                <div className="fixed inset-0 z-[-1] cursor-default" onClick={() => setBellOpen(false)} />
                <div className="flex items-center justify-between mb-2">
                  <p style={{ fontSize: 13, fontWeight: 800, color: '#0b1b34', margin: 0 }}>Notificações</p>
                  <span style={{ fontSize: 10, fontWeight: 700, color: '#8a99ad' }}>tempo real</span>
                </div>

                {isSessionActive && activeDriver ? (
                  <div className="rounded-xl border p-3 flex items-start gap-2.5" style={{ background: '#eaf1ff', borderColor: '#c7d8fb' }}>
                    <Activity style={{ width: 16, height: 16, color: '#1a56e8', marginTop: 2 }} />
                    <div>
                      <p style={{ margin: 0, fontSize: 12, fontWeight: 800, color: '#1a3f8f' }}>
                        Conciliação em andamento
                      </p>
                      <p style={{ margin: '2px 0 0', fontSize: 11.5, color: '#3f5b8a' }}>
                        Motorista <strong>{activeDriver.name}</strong> — placa {activeDriver.vehicle_plate}.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border p-3 flex items-start gap-2.5" style={{ background: '#f8fafc', borderColor: '#e4eaf3' }}>
                    <Check style={{ width: 16, height: 16, color: '#12864b', marginTop: 2 }} />
                    <div>
                      <p style={{ margin: 0, fontSize: 12, fontWeight: 800, color: '#0b1b34' }}>
                        Nenhum alerta pendente
                      </p>
                      <p style={{ margin: '2px 0 0', fontSize: 11.5, color: '#64748b' }}>
                        Você será avisado quando outro operador travar um Pix, iniciar ou concluir uma conciliação.
                      </p>
                    </div>
                  </div>
                )}

                <p style={{ margin: '10px 4px 0', fontSize: 10.5, color: '#8a99ad' }}>
                  Avisos aparecem também no canto inferior direito da tela.
                </p>
              </div>
            )}
          </div>

          {/* Ajuda */}
          <div className="relative">
            <button
              type="button"
              className="header-icon-btn"
              onClick={() => { setHelpOpen(!helpOpen); setBellOpen(false); setUserDropdownOpen(false); }}
              title="Ajuda rápida"
            >
              <HelpCircle style={{ width: 18, height: 18 }} />
            </button>

            {helpOpen && (
              <div className="header-popover" style={{ width: 330 }}>
                <div className="fixed inset-0 z-[-1] cursor-default" onClick={() => setHelpOpen(false)} />
                <p style={{ fontSize: 13, fontWeight: 800, color: '#0b1b34', margin: '0 0 10px' }}>Como usar o ConciliaPix</p>
                <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 9 }}>
                  <li className="flex items-start gap-2.5" style={{ fontSize: 11.5, color: '#475569' }}>
                    <Search style={{ width: 15, height: 15, color: '#1a56e8', marginTop: 1, flexShrink: 0 }} />
                    <span>Pesquise por pagador, CPF/CNPJ, FITID, valor ou número do documento.</span>
                  </li>
                  <li className="flex items-start gap-2.5" style={{ fontSize: 11.5, color: '#475569' }}>
                    <Filter style={{ width: 15, height: 15, color: '#1a56e8', marginTop: 1, flexShrink: 0 }} />
                    <span>Use as pílulas de status e os filtros detalhados para isolar lançamentos.</span>
                  </li>
                  <li className="flex items-start gap-2.5" style={{ fontSize: 11.5, color: '#475569' }}>
                    <Users style={{ width: 15, height: 15, color: '#1a56e8', marginTop: 1, flexShrink: 0 }} />
                    <span>Inicie uma conciliação para vincular os Pix ao motorista e travar os lançamentos.</span>
                  </li>
                  <li className="flex items-start gap-2.5" style={{ fontSize: 11.5, color: '#475569' }}>
                    <ShieldCheck style={{ width: 15, height: 15, color: '#12864b', marginTop: 1, flexShrink: 0 }} />
                    <span>Estornos e itens desconsiderados ficam bloqueados contra conciliação.</span>
                  </li>
                </ul>
              </div>
            )}
          </div>

          {/* Usuário */}
          <div className="relative">
            <button
              type="button"
              onClick={() => { setUserDropdownOpen(!userDropdownOpen); setBellOpen(false); setHelpOpen(false); }}
              className="flex items-center gap-2.5 rounded-full bg-white cursor-pointer transition-all"
              style={{ padding: '5px 12px 5px 5px', border: '1px solid #e4eaf3', boxShadow: '0 1px 2px rgba(11,27,52,.04)' }}
              title={`Logado como: ${currentUser?.name} (${currentUser?.email})`}
            >
              <div
                className="rounded-full flex items-center justify-center font-extrabold text-white shrink-0"
                style={{ width: 34, height: 34, background: 'linear-gradient(180deg,#2a63f6,#1a4fe0)', fontSize: 14 }}
              >
                {currentUser?.name?.charAt(0) || 'U'}
              </div>
              <div className="hidden md:flex flex-col items-start leading-none gap-1">
                <span style={{ fontSize: 12.5, fontWeight: 800, color: '#0b1b34', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {currentUser?.name || 'Usuário'}
                </span>
                <span style={{ fontSize: 10.5, color: '#64748b', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {currentUser?.email}
                </span>
              </div>
              <ChevronDown style={{ width: 15, height: 15, color: '#64748b', flexShrink: 0 }} />
            </button>

            {userDropdownOpen && (
              <div className="header-popover" style={{ width: 288 }}>
                <div className="fixed inset-0 z-[-1] cursor-default" onClick={() => setUserDropdownOpen(false)} />
                <div className="px-3 py-2.5 rounded-xl mb-2" style={{ background: '#f6f9fe', border: '1px solid #e4eaf3' }}>
                  <p className="flex items-center gap-1.5" style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.7, textTransform: 'uppercase', color: '#1a56e8', margin: 0 }}>
                    <UserCheck style={{ width: 12, height: 12 }} />
                    Sessão autenticada
                  </p>
                  <p style={{ fontSize: 13, fontWeight: 800, color: '#0b1b34', margin: '4px 0 0' }}>{currentUser?.name}</p>
                  <p style={{ fontSize: 11, color: '#64748b', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{currentUser?.email}</p>
                  <div className="flex items-center gap-1.5 flex-wrap" style={{ marginTop: 7 }}>
                    <span style={{ fontSize: 9, fontWeight: 800, padding: '2px 7px', borderRadius: 5, background: currentUser?.role === 'ADMIN' ? '#ede9fe' : currentUser?.role === 'OPERATOR' ? '#dbeafe' : '#e2e8f0', color: currentUser?.role === 'ADMIN' ? '#6d28d9' : currentUser?.role === 'OPERATOR' ? '#1e40af' : '#334155' }}>
                      {currentUser?.role}
                    </span>
                    <span style={{ fontSize: 9, fontWeight: 800, padding: '2px 7px', borderRadius: 5, background: isMatriz ? '#fef3c7' : '#dcfce7', color: isMatriz ? '#92400e' : '#166534' }}>
                      {currentCompany.name}
                    </span>
                  </div>
                </div>

                <div className="p-1 space-y-1">
                  <button
                    onClick={() => { setUserDropdownOpen(false); setBackupModalOpen(true); }}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs flex items-center gap-2.5 hover:bg-blue-50 text-blue-900 font-bold transition-colors cursor-pointer"
                  >
                    <Database style={{ width: 15, height: 15, color: '#1a56e8', flexShrink: 0 }} />
                    <span>Backup &amp; Nuvem</span>
                  </button>

                  <button
                    onClick={() => { setUserDropdownOpen(false); setChangePasswordModalOpen(true); }}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs flex items-center gap-2.5 hover:bg-slate-50 text-slate-700 font-semibold transition-colors cursor-pointer"
                  >
                    <Key style={{ width: 15, height: 15, color: '#1a56e8', flexShrink: 0 }} />
                    <span>Alterar Minha Senha</span>
                  </button>

                  <button
                    onClick={() => { setUserDropdownOpen(false); setSwitchUserModalOpen(true); }}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs flex items-center gap-2.5 hover:bg-slate-50 text-slate-700 font-semibold transition-colors cursor-pointer"
                  >
                    <Users style={{ width: 15, height: 15, color: '#64748b', flexShrink: 0 }} />
                    <span>Trocar de Usuário (requer senha)</span>
                  </button>

                  <div style={{ paddingTop: 4, marginTop: 4, borderTop: '1px solid #eef2f8' }}>
                    <button
                      onClick={() => { setUserDropdownOpen(false); logout(); }}
                      className="w-full text-left px-3 py-2 rounded-xl text-xs flex items-center gap-2.5 hover:bg-red-50 text-red-700 font-bold transition-colors cursor-pointer"
                    >
                      <LogOut style={{ width: 15, height: 15, color: '#dc2626', flexShrink: 0 }} />
                      <span>Sair / Bloquear Sistema</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      <BackupModal
        isOpen={backupModalOpen}
        onClose={() => setBackupModalOpen(false)}
      />

      <ChangePasswordModal
        isOpen={changePasswordModalOpen}
        onClose={() => setChangePasswordModalOpen(false)}
      />

      <SwitchUserModal
        isOpen={switchUserModalOpen}
        onClose={() => setSwitchUserModalOpen(false)}
      />
    </>
  );
};
