import React from 'react';
import { useAuth } from '../context/AuthContext';
import { useCompany } from '../context/CompanyContext';
import {
  LayoutDashboard,
  ClipboardCheck,
  CloudDownload,
  BarChart3,
  Truck,
  ShieldCheck,
  Users,
  Settings,
  PlusCircle,
  Upload,
  Building2,
  ChevronDown
} from 'lucide-react';

type TabId = 'conciliation' | 'drivers' | 'sessions' | 'batches' | 'reports' | 'users' | 'backup' | 'logs';

interface SidebarProps {
  currentTab: TabId;
  setCurrentTab: (tab: TabId) => void;
  isCollapsed: boolean;
  setIsCollapsed: (val: boolean) => void;
  onOpenUpload: () => void;
  onOpenStartSession: () => void;
}

const BrandMark: React.FC = () => (
  <img
    src="/caminhaoagua.webp"
    alt="ConciliaPix"
    width={42}
    height={42}
    style={{ width: 42, height: 42, objectFit: 'contain', display: 'block' }}
  />
);

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  setCurrentTab,
  isCollapsed,
  setIsCollapsed,
  onOpenUpload,
  onOpenStartSession
}) => {
  const { currentUser } = useAuth();
  const { currentCompany, setCurrentCompany, canSwitchCompany } = useCompany();
  const isMatriz = currentCompany.id === 'matriz' || currentCompany.code === 'MATRIZ';

  const menuItems: { id: TabId; label: string; icon: typeof LayoutDashboard; adminOnly?: boolean }[] = [
    { id: 'conciliation', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'sessions', label: 'Acertos Finalizados', icon: ClipboardCheck },
    { id: 'batches', label: 'Extratos Importados', icon: CloudDownload },
    { id: 'reports', label: 'Relatórios', icon: BarChart3 },
    { id: 'drivers', label: 'Motoristas', icon: Truck },
    { id: 'logs', label: 'Logs do Sistema', icon: ShieldCheck, adminOnly: true },
    { id: 'users', label: 'Controle de Usuários', icon: Users, adminOnly: true },
    { id: 'backup', label: 'Configurações', icon: Settings }
  ];

  const visibleItems = menuItems.filter(
    (item) => !item.adminOnly || currentUser?.role === 'ADMIN'
  );

  return (
    <>
      {/* Mobile backdrop */}
      {!isCollapsed && (
        <div
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-[200] md:hidden"
          onClick={() => setIsCollapsed(true)}
        />
      )}

      <aside className={`fluent-sidebar z-[210] ${isCollapsed ? 'is-collapsed' : ''}`}>
        {/* Marca */}
        <div className="fluent-brand">
          <div className="fluent-brand-icon">
            <BrandMark />
          </div>
          <div className="fluent-brand-name">
            <span style={{ display: 'flex', alignItems: 'baseline', gap: '5px' }}>
              ConciliaPix
              <span style={{ color: '#FFC61A', fontSize: '17px', fontWeight: 800, marginTop: 0 }}>Pro</span>
            </span>
            <span>Conciliação Bancária &amp; Recebimentos</span>
          </div>
        </div>

        {/* Unidade ativa */}
        <button
          type="button"
          className="fluent-unit-selector"
          onClick={() => canSwitchCompany && setCurrentCompany(isMatriz ? 'filial' : 'matriz')}
          title={canSwitchCompany ? 'Alternar entre Matriz e Filial' : 'Unidade ativa'}
          style={{ cursor: canSwitchCompany ? 'pointer' : 'default', textAlign: 'left', width: '100%' }}
        >
          <span style={{ marginTop: 0 }}>Unidade ativa</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
            <Building2 style={{ width: 17, height: 17, color: '#8fb4f5', flexShrink: 0 }} />
            <span style={{ flex: 1, color: '#ffffff', fontWeight: 700, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {currentCompany.name}
            </span>
            {canSwitchCompany && <ChevronDown style={{ width: 15, height: 15, color: '#9fb6d8', flexShrink: 0 }} />}
          </div>
        </button>

        {/* Navegação */}
        <nav className="fluent-nav-menu">
          {visibleItems.map((item) => {
            const isActive = currentTab === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setCurrentTab(item.id);
                  // No mobile a gaveta fecha ao escolher; no desktop a barra
                  // permanece aberta até o operador clicar no botão de menu.
                  if (window.innerWidth < 768) setIsCollapsed(true);
                }}
                className={`fluent-nav-item ${isActive ? 'active' : ''}`}
                title={item.label}
              >
                <Icon style={{ width: 19, height: 19, flexShrink: 0 }} />
                <span style={{ display: 'block', fontSize: '13.5px', fontWeight: isActive ? 700 : 600, color: 'inherit', marginTop: 0 }}>
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>

        {/* Ações principais */}
        <div className="fluent-sidebar-actions">
          <button
            type="button"
            onClick={onOpenStartSession}
            className="dash-action is-primary"
            style={{ width: '100%', height: 46, fontSize: 13.5 }}
          >
            <PlusCircle style={{ width: 18, height: 18 }} />
            Nova Conciliação
          </button>
          <button
            type="button"
            onClick={onOpenUpload}
            className="dash-action"
            style={{ width: '100%', height: 46, fontSize: 13.5, color: '#1a56e8', borderColor: '#c7d8fb' }}
          >
            <Upload style={{ width: 18, height: 18 }} />
            Importar Extrato
          </button>
        </div>
      </aside>
    </>
  );
};
