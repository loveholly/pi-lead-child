import { Button, Card, Column, Screen, ScrollArea, Text } from '@pi-lead-child/components';
import { useRouter } from 'expo-router';
import { pairingMessages } from '@/components/pairing.messages';
import { gatewayMessages } from '@/features/settings/gateway.messages';
import { RemoteNotesForm } from '@/features/settings/SavedGateway';
import { useMessages } from '@/i18n';

export default function RemoteNotesScreen() {
  const router = useRouter();
  const m = useMessages(gatewayMessages);
  const pairing = useMessages(pairingMessages);
  return <Screen bg="canvas" edges={['top', 'bottom', 'left', 'right']}>
    <ScrollArea fillContent>
      <Column px="page-x" py="page-y">
        <Card w="100%" maxW={520} self="center" p="page-card" gap="card-row">
          <Text size="page-title" weight="bold">{m.notes}</Text>
          <RemoteNotesForm />
          <Button variant="outline" label={pairing.close} onPress={() => router.back()} />
        </Card>
      </Column>
    </ScrollArea>
  </Screen>;
}
