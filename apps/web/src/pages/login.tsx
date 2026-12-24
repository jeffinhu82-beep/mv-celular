import { zodResolver } from '@hookform/resolvers/zod';
import { loginSchema, type SessionUser } from '@loja/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { z } from 'zod';
import { AuthFrame, greeting } from '@/components/layout/auth-frame.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input } from '@/components/ui/input.tsx';
import { api, errorMessage } from '@/lib/api.ts';
import { useAuth } from '@/lib/auth.tsx';
import { hostInfo } from '@/lib/host.ts';

type LoginForm = z.input<typeof loginSchema>;

export function LoginPage() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [error, setError] = useState<string | null>(null);
  const [hello] = useState(() => greeting(new Date().getHours()));
  const form = useForm<LoginForm>({ resolver: zodResolver(loginSchema), defaultValues: { login: '', password: '' } });

  if (user) return <Navigate to={user.mustChangePassword ? '/trocar-senha' : '/'} replace />;

  const submit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      const response = await api.post<{ user: SessionUser }>('/api/auth/login', values);
      setUser(response.user);
      const from = (location.state as { from?: string } | null)?.from;
      navigate(response.user.mustChangePassword ? '/trocar-senha' : from && from !== '/login' ? from : '/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      form.setValue('password', '');
      form.setFocus('password');
    }
  });

  return (
    <AuthFrame
      eyebrow={hello}
      footer={
        <>
          <p className="mt-4 px-1 text-sm text-muted">Esqueceu a senha? Fale com o administrador.</p>
          {hostInfo().menuFiscal && <p className="mt-2 px-1 text-xs font-medium text-muted">MENU FISCAL INACESSÍVEL NESTA TELA</p>}
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger-text">
            {error}
          </p>
        )}
        <Field label="E-mail ou usuário" error={form.formState.errors.login?.message}>
          <Input type="text" inputMode="email" autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus className="h-11" {...form.register('login')} />
        </Field>
        <Field label="Senha" error={form.formState.errors.password?.message}>
          <Input type="password" autoComplete="current-password" className="h-11" {...form.register('password')} />
        </Field>
        <Button type="submit" variant="primary" size="lg" className="mt-1" loading={form.formState.isSubmitting}>
          Entrar
        </Button>
      </form>
    </AuthFrame>
  );
}
