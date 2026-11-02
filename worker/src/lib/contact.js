// 「聯絡我們」：圖文選單那一格會讓客人送出這串關鍵字，webhook 看到就回一張 Flex 卡片。
// 電話、地圖、Instagram 還沒填的就不會出現在卡片上；填好後重新部署即可。
export const CONTACT_KEYWORD = '聯絡我們';

export const CONTACT = {
  name: 'Ultra Fitness',
  phone: '04-2389-0066',
  mapUrl: 'https://share.google/fKipvbAzsocqDbi2T',
  instagramUrl: 'https://www.instagram.com/ultrafitness.tw/',
  websiteUrl: 'https://ultrafitness.com.tw',
};

const button = (label, uri, primary) => ({
  type: 'button', style: primary ? 'primary' : 'secondary', color: primary ? '#F5821E' : undefined, height: 'sm', action: { type: 'uri', label, uri },
});

export function contactFlex(contact = CONTACT) {
  const phone = contact.phone.replace(/[\s()-]/g, '');
  const buttons = [
    phone && button(`電話 ${contact.phone}`, `tel:${phone}`, true),
    contact.mapUrl && button('店面位置（地圖）', contact.mapUrl),
    contact.instagramUrl && button('Instagram', contact.instagramUrl),
    contact.websiteUrl && button('官方網站', contact.websiteUrl),
  ].filter(Boolean);
  return {
    type: 'flex',
    altText: '聯絡我們',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'md',
        contents: [
          { type: 'text', text: contact.name, weight: 'bold', size: 'xl' },
          { type: 'text', text: '聯絡我們', size: 'sm', color: '#888888' },
          { type: 'box', layout: 'vertical', spacing: 'sm', margin: 'lg', contents: buttons },
        ],
      },
    },
  };
}
